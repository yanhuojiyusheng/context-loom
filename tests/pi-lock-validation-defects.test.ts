import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { createLoomServer } from '../src/server.ts';

function piSessionJsonl(sessionId: string, cwd: string, prompt: string, reply: string): string {
  return [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp: '2026-04-01T00:00:00.000Z',
      cwd,
    }),
    JSON.stringify({
      type: 'message',
      id: 'u1',
      parentId: null,
      timestamp: '2026-04-01T00:00:01.000Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: prompt }],
      },
    }),
    JSON.stringify({
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp: '2026-04-01T00:00:02.000Z',
      message: {
        role: 'assistant',
        model: 'gpt-5',
        provider: 'openai',
        content: [{ type: 'text', text: reply }],
        usage: { input: 100, output: 20, totalTokens: 120 },
      },
    }),
  ].join('\n');
}

async function listen(server: ReturnType<typeof createLoomServer>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

async function fixture(
  run: (context: { base: string; root: string; storage: AsyncStorage }) => Promise<void>,
): Promise<void> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-pi-lock-validation-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  await mkdir(dataDir, { recursive: true });
  await mkdir(root, { recursive: true });
  const storage = new AsyncStorage(join(dataDir, 'loom.sqlite'), false);
  const server = createLoomServer({
    dataDir,
    piRoots: [root],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    codexRoots: [],
    openclawRoots: [],
    storage,
  });
  try {
    await server.ready();
    const base = await listen(server);
    await run({ base, root, storage });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
}

async function addPiSession(root: string, sessionId: string): Promise<string> {
  const file = join(root, `${sessionId}.jsonl`);
  await writeFile(
    file,
    `${piSessionJsonl(sessionId, '/repo/test', `prompt ${sessionId}`, `reply ${sessionId}`)}\n`,
    'utf8',
  );
  return file;
}

async function waitForPiSync(storage: AsyncStorage, base: string, expected: number): Promise<void> {
  const syncRes = await fetch(`${base}/api/pi/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'all' }),
  });
  assert.ok(syncRes.status === 200 || syncRes.status === 202);
  const deadline = Date.now() + 30_000;
  let sources = await storage.listPiSources();
  let state = await storage.getPiSyncState();
  while (
    (sources.length < expected || !state || state.phase !== 'idle' || state.completed < expected) &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 30));
    sources = await storage.listPiSources();
    state = await storage.getPiSyncState();
  }
  assert.equal(sources.length, expected, JSON.stringify(state));
  assert.equal(state?.phase, 'idle', JSON.stringify(state));
}

test('explicit delete without sourceId obeys Pi locks and live activity checks', async () => {
  await fixture(async ({ base, root, storage }) => {
    await addPiSession(root, 'sess-m2-lock');
    await addPiSession(root, 'sess-m2-live');
    await waitForPiSync(storage, base, 2);
    const sources = await storage.listPiSources();
    const lockSource = sources.find((item) => item.sessionId === 'sess-m2-lock');
    assert.ok(lockSource);

    let releaseHide!: () => void;
    const hideGate = new Promise<void>((resolve) => {
      releaseHide = resolve;
    });
    let enteredHide!: () => void;
    const hideEntered = new Promise<void>((resolve) => {
      enteredHide = resolve;
    });
    const originalHide = storage.hidePiSession.bind(storage);
    storage.hidePiSession = async (sessionId, baseline) => {
      enteredHide();
      await hideGate;
      return originalHide(sessionId, baseline);
    };
    const hidePromise = fetch(`${base}/api/pi/sessions/${lockSource.id}/hide`, { method: 'POST' });
    await hideEntered;
    try {
      const deleteRes = await fetch(`${base}/api/home/sessions/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessions: [{ sessionId: 'sess-m2-lock' }] }),
      });
      assert.equal(deleteRes.status, 409);
    } finally {
      releaseHide();
    }
    assert.equal((await hidePromise).status, 200);

    const pollRes = await fetch(`${base}/api/pi/current/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        instanceId: 'pi-live-m2',
        sessionId: 'sess-m2-live',
        revision: 1,
        branchId: null,
        supported: true,
      }),
    });
    assert.equal(pollRes.status, 200);
    const activeDeleteRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: 'sess-m2-live' }] }),
    });
    assert.equal(activeDeleteRes.status, 409);
    const activeDeleteBody = (await activeDeleteRes.json()) as { activeBlocked: string[] };
    assert.deepEqual(activeDeleteBody.activeBlocked, ['sess-m2-live']);
    const remaining = await storage.listPiSources();
    assert.ok(
      remaining.some((item) => item.sessionId === 'sess-m2-live' && item.status === 'available'),
    );
    assert.equal(existsSync(join(root, 'sess-m2-live.jsonl')), true);
  });
});

test('batch Pi restore acquires the mutation lock before awaiting Loom trash restores', async () => {
  await fixture(async ({ base, root, storage }) => {
    const restoreFile = await addPiSession(root, 'sess-m3-restore');
    await addPiSession(root, 'sess-m3-hide');
    await waitForPiSync(storage, base, 2);
    await storage.create({
      id: 'req-loom-m3',
      sessionId: 'loom-m3',
      createdAt: '2026-04-01T10:00:00.000Z',
      request: {
        protocol: 'openai',
        endpoint: '/v1/chat/completions',
        method: 'POST',
        url: 'https://example.test/v1/chat/completions',
        headers: {},
        body: { model: 'gpt-5', messages: [{ role: 'user', content: 'Loom batch prompt' }] },
      },
      summary: { model: 'gpt-5', firstUser: 'Loom batch prompt' },
    });
    await storage.complete('req-loom-m3', { status: 'complete', response: { ok: true } });

    type SummaryRow = { key: string; sessionId: string; sourceId: string | null };
    let rows: SummaryRow[] = [];
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const listRes = await fetch(`${base}/api/home/sessions?page=0&limit=50&format=summary`);
      const listBody = (await listRes.json()) as { rows: SummaryRow[] };
      rows = listBody.rows;
      const hasLoom = rows.some((row) => row.sessionId === 'loom-m3');
      const hasRestore = rows.some(
        (row) => row.sessionId === 'sess-m3-restore' && row.sourceId !== null,
      );
      const hasHide = rows.some((row) => row.sessionId === 'sess-m3-hide' && row.sourceId !== null);
      if (hasLoom && hasRestore && hasHide) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const loomRow = rows.find((row) => row.sessionId === 'loom-m3');
    const restoreRow = rows.find((row) => row.sessionId === 'sess-m3-restore');
    const hideRow = rows.find((row) => row.sessionId === 'sess-m3-hide');
    assert.ok(loomRow && restoreRow?.sourceId && hideRow?.sourceId);

    const deleteRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [loomRow, restoreRow].map((row) => ({
          key: row.key,
          sessionId: row.sessionId,
          sourceId: row.sourceId,
        })),
        archivePiFiles: true,
      }),
    });
    assert.equal(deleteRes.status, 200);

    let releaseLoom!: () => void;
    const loomGate = new Promise<void>((resolve) => {
      releaseLoom = resolve;
    });
    let enteredLoom!: () => void;
    const loomEntered = new Promise<void>((resolve) => {
      enteredLoom = resolve;
    });
    const originalRestore = storage.restoreTrashedSession.bind(storage);
    let firstRestore = true;
    storage.restoreTrashedSession = async (key, currentIdentity) => {
      if (firstRestore) {
        firstRestore = false;
        enteredLoom();
        await loomGate;
      }
      return originalRestore(key, currentIdentity);
    };

    const batchPromise = fetch(`${base}/api/home/sessions/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allMatching: true }),
    });
    let hideStatus = 0;
    await loomEntered;
    try {
      const hideRes = await fetch(`${base}/api/pi/sessions/${hideRow.sourceId}/hide`, {
        method: 'POST',
      });
      hideStatus = hideRes.status;
    } finally {
      releaseLoom();
    }
    const batchRes = await batchPromise;
    assert.equal(hideStatus, 409);
    assert.equal(batchRes.status, 200);
    const batchBody = (await batchRes.json()) as {
      restored: Array<{ sessionId: string }>;
    };
    assert.deepEqual(batchBody.restored.map((item) => item.sessionId).sort(), [
      'loom-m3',
      'sess-m3-restore',
    ]);
    assert.equal(existsSync(restoreFile), true);
  });
});

test('archive delete reports in-progress sessions as blocked instead of activeBlocked', async () => {
  await fixture(async ({ base, root, storage }) => {
    const file = await addPiSession(root, 'sess-ip');
    await waitForPiSync(storage, base, 1);
    await storage.create({
      id: 'req-ip',
      sessionId: 'sess-ip',
      createdAt: '2026-04-01T10:00:00.000Z',
      request: {
        protocol: 'openai',
        endpoint: '/v1/chat/completions',
        method: 'POST',
        url: 'https://example.test/v1/chat/completions',
        headers: {},
        body: { model: 'gpt-5', messages: [{ role: 'user', content: 'in progress' }] },
      },
      summary: { model: 'gpt-5', firstUser: 'in progress' },
    });
    const deleteRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ sessionId: 'sess-ip' }],
        archivePiFiles: true,
      }),
    });
    assert.equal(deleteRes.status, 409);
    const body = (await deleteRes.json()) as {
      error: string;
      activeBlocked: string[];
      blocked: string[];
    };
    assert.match(body.error, /in-progress request/);
    assert.deepEqual(body.activeBlocked, []);
    assert.deepEqual(body.blocked, ['sess-ip']);
    assert.equal(existsSync(file), true);
    const plainDeleteRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: 'sess-ip' }] }),
    });
    assert.equal(plainDeleteRes.status, 409);
    const plainBody = (await plainDeleteRes.json()) as {
      error: string;
      activeBlocked: string[];
      blocked: string[];
    };
    assert.match(plainBody.error, /in-progress request/);
    assert.deepEqual(plainBody.activeBlocked, []);
    assert.deepEqual(plainBody.blocked, ['sess-ip']);
    assert.equal(existsSync(file), true);
  });
});

test('batch restore orders captured and Pi trash so archived files survive colliding keys', async () => {
  await fixture(async ({ base, root, storage }) => {
    const sessionId = 'sess-dup-batch';
    const fileA = join(root, 'a-batch.jsonl');
    const fileB = join(root, 'b-batch.jsonl');
    await writeFile(
      fileA,
      `${piSessionJsonl(sessionId, '/repo/test', 'prompt a', 'reply a')}\n`,
      'utf8',
    );
    await writeFile(
      fileB,
      `${piSessionJsonl(sessionId, '/repo/test', 'prompt b', 'reply b')}\n`,
      'utf8',
    );
    const identity = (path: string) => {
      const info = statSync(path, { bigint: true });
      return `${info.dev}:${info.ino}`;
    };
    for (const [id, path] of [
      ['source-one', fileA],
      ['source-two', fileB],
    ] as const) {
      await storage.putPiSource({
        id,
        sessionId,
        path,
        root,
        identity: identity(path),
        status: 'available',
      });
    }
    await storage.create({
      id: 'req-dup-batch',
      sessionId,
      createdAt: '2026-04-01T10:00:00.000Z',
      request: {
        protocol: 'openai',
        endpoint: '/v1/chat/completions',
        method: 'POST',
        url: 'https://example.test/v1/chat/completions',
        headers: {},
        body: { model: 'gpt-5', messages: [{ role: 'user', content: 'batch' }] },
      },
      summary: { model: 'gpt-5', firstUser: 'batch' },
    });
    await storage.complete('req-dup-batch', { status: 'complete', response: { ok: true } });

    type SummaryRow = { key: string; sessionId: string; sourceId: string | null };
    const activeRows = async () => {
      const res = await fetch(`${base}/api/home/sessions?page=0&limit=50&format=summary`);
      return ((await res.json()) as { rows: SummaryRow[] }).rows;
    };
    const deleteRows = async (targets: SummaryRow[]) => {
      const res = await fetch(`${base}/api/home/sessions/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessions: targets.map((row) => ({
            key: row.key,
            sessionId: row.sessionId,
            sourceId: row.sourceId,
          })),
          archivePiFiles: true,
        }),
      });
      assert.equal(res.status, 200);
    };

    let rows: SummaryRow[] = [];
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      rows = await activeRows();
      if (rows.filter((row) => row.sessionId === sessionId).length >= 3) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const captured = rows.find(
      (row) => row.key === `session:${sessionId}` && row.sourceId === null,
    );
    const sources = rows
      .filter((row) => row.sessionId === sessionId && row.sourceId !== null)
      .sort((left, right) => left.key.localeCompare(right.key));
    assert.ok(captured && sources.length === 2);

    await deleteRows([captured]);
    rows = await activeRows();
    const firstSource = rows.find((row) => row.sessionId === sessionId && row.sourceId !== null);
    assert.ok(firstSource);
    await deleteRows([firstSource]);
    rows = await activeRows();
    const lastSource = rows.find((row) => row.sessionId === sessionId && row.sourceId !== null);
    assert.ok(lastSource);
    await deleteRows([lastSource]);

    const trashRes = await fetch(
      `${base}/api/home/sessions?page=0&limit=50&format=summary&view=trash`,
    );
    const trashKeys = ((await trashRes.json()) as { rows: SummaryRow[] }).rows
      .filter((row) => row.sessionId === sessionId)
      .map((row) => row.key)
      .sort();
    assert.equal(trashKeys.length, 3);
    assert.ok(trashKeys.includes(`captured:${sessionId}`));
    assert.ok(trashKeys.includes(`session:${sessionId}`));
    assert.ok(trashKeys.some((key) => key.startsWith('source:')));

    const restoreRes = await fetch(`${base}/api/home/sessions/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allMatching: true }),
    });
    assert.equal(restoreRes.status, 200);
    const restoreBody = (await restoreRes.json()) as {
      restored: Array<{ key: string; kind: string; piFileRestored?: boolean }>;
      failed: Array<{ key: string; error: string }>;
      restoredFromArchiveCount: number;
    };
    assert.deepEqual(restoreBody.failed, []);
    assert.equal(restoreBody.restored.length, 3);
    assert.equal(restoreBody.restoredFromArchiveCount, 2);
    assert.deepEqual(
      restoreBody.restored
        .filter((item) => item.kind === 'pi')
        .map((item) => item.piFileRestored)
        .sort(),
      [true, true],
    );
    assert.equal(
      restoreBody.restored.some((item) => item.key === `captured:${sessionId}`),
      true,
    );
    assert.equal(existsSync(fileA), true);
    assert.equal(existsSync(fileB), true);
    assert.ok(await storage.get('req-dup-batch'));
  });
});

test('cleaned sibling sources do not block Pi hide baseline, restore, or delete-missing', async () => {
  await fixture(async ({ base, root, storage }) => {
    const sessionId = 'sess-cleaned-sibling';
    const fileA = await addPiSession(root, sessionId);
    await waitForPiSync(storage, base, 1);
    const sources = (await storage.listPiSources()).filter(
      (item) => item.sessionId === sessionId && item.status !== 'cleaned',
    );
    assert.equal(sources.length, 1);
    const sourceA = sources[0];
    assert.ok(sourceA);
    await storage.putPiSource({
      id: 'cleaned-sibling',
      sessionId,
      path: join(root, 'cleaned-sibling.jsonl'),
      root,
      identity: 'synthetic-cleaned-sibling',
      status: 'cleaned',
    });

    const listRes = await fetch(`${base}/api/pi/sessions`);
    const list = (await listRes.json()) as Array<{
      id: string;
      sessionId: string;
      conflict: boolean;
    }>;
    const listedA = list.find((item) => item.id === sourceA.id);
    assert.equal(listedA?.conflict, false);
    assert.equal(
      list.some((item) => item.id === 'cleaned-sibling'),
      false,
    );

    const hideRes = await fetch(`${base}/api/pi/sessions/${String(sourceA.id)}/hide`, {
      method: 'POST',
    });
    assert.equal(hideRes.status, 200);
    const hideBody = (await hideRes.json()) as { ok: boolean; baselineEstablished: boolean };
    assert.equal(hideBody.baselineEstablished, true);

    const restoreRes = await fetch(`${base}/api/pi/sessions/${String(sourceA.id)}/restore`, {
      method: 'POST',
    });
    assert.equal(restoreRes.status, 200);

    await rm(fileA, { force: true });
    const cleanupRes = await fetch(`${base}/api/pi/sessions/${String(sourceA.id)}/delete-missing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(cleanupRes.status, 200);
  });
});

test('POST /api/pi/payload rejects non-object payloads', async () => {
  await fixture(async ({ base }) => {
    for (const payload of [null, [], 'text', 123]) {
      const res = await fetch(`${base}/api/pi/payload`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-m4', payload }),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, 'Expected { sessionId, payload, piRequestId? }');
    }
    const missing = await fetch(`${base}/api/pi/payload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-m4' }),
    });
    assert.equal(missing.status, 400);

    const payload = { model: 'gpt-5', messages: [{ role: 'user', content: 'ok' }] };
    const saved = await fetch(`${base}/api/pi/payload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-m4', payload }),
    });
    assert.equal(saved.status, 200);
    const { key } = (await saved.json()) as { key: string };
    const original = await fetch(`${base}/api/pi/payload/${key}`);
    assert.equal(original.status, 200);
    assert.deepEqual(await original.json(), payload);
  });
});
