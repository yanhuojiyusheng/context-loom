import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import {
  configuredPiMaxFileBytes,
  defaultPiMaxFileBytes,
  formatByteSize,
} from '../src/pi-current-limits.ts';
import { PiSync } from '../src/pi-sync.ts';
import { ReadDeadlineError, readScope } from '../src/read-deadline.ts';

const session = (id: string) =>
  `${JSON.stringify({ type: 'session', version: 3, id })}\n${JSON.stringify({ type: 'message', id: 'u', parentId: null, message: { role: 'user', content: 'hello' } })}\n`;

test('sync failures retain parser evidence across restart and unrelated targeted retries', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-sync-failures-')));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const first = join(root, 'first.jsonl');
  const second = join(root, 'second.jsonl');
  await writeFile(first, '{not json}\n');
  await writeFile(second, '{"type":"session"}\n');
  const database = join(dir, 'store.sqlite');
  let storage = new AsyncStorage(database);
  let sync = new PiSync(storage, { roots: [root] });
  let release = () => {};
  try {
    await sync.scan();
    const initial = await storage.getPiSyncState();
    assert.equal(initial?.failed, 2);
    const firstFailure = initial?.failures?.find((item) => item.path === first);
    const secondFailure = initial?.failures?.find((item) => item.path === second);
    assert.match(firstFailure?.error ?? '', /invalid-json.*line 1/i);
    assert.match(secondFailure?.error ?? '', /invalid-header.*line 1/i);
    assert(firstFailure?.failedAt);
    assert(firstFailure.lastAttemptAt);
    await sync.stop();
    await storage.close();
    storage = new AsyncStorage(database);
    sync = new PiSync(storage, { roots: [root] });
    assert.deepEqual((await storage.getPiSyncState())?.failures, initial?.failures);
    await writeFile(first, session('first'));
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    release = gate.resolve;
    const original = storage.putPiSource.bind(storage);
    storage.putPiSource = async (source) => {
      if (source.path === first) {
        entered.resolve();
        await gate.promise;
      }
      return original(source);
    };
    const retry = sync.scan('failed', { root, path: first });
    await entered.promise;
    const running = await storage.getPiSyncState();
    assert.equal(running?.failed, 2, 'starting a scan must not erase the previous failures');
    assert.equal(running?.failures?.find((item) => item.path === first)?.status, 'retrying');
    const untouched = running?.failures?.find((item) => item.path === second);
    assert.equal(untouched?.status, 'pending');
    assert.equal(untouched?.error, secondFailure?.error);
    release();
    await retry;
    const after = await storage.getPiSyncState();
    assert.equal(after?.failed, 1);
    assert.equal(after?.failures?.[0]?.path, second);
    assert.equal(after?.failures?.[0]?.status, 'pending');
    assert.equal(after?.failures?.[0]?.failedAt, secondFailure?.failedAt);
    assert.equal(after?.failures?.[0]?.lastAttemptAt, secondFailure?.lastAttemptAt);
    await writeFile(second, session('second'));
    await sync.scan('failed', { root, path: second });
    const repaired = await storage.getPiSyncState();
    assert.equal(repaired?.failed, 0);
    assert.equal(repaired?.error, null);
    assert.equal(repaired?.phase, 'idle');
    assert.deepEqual((await storage.listPiSourceRefs()).map((source) => source.sessionId).sort(), [
      'first',
      'second',
    ]);
  } finally {
    release();
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an unreadable sync root retains its filesystem cause until that root recovers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-sync-unreadable-'));
  const root = join(dir, 'sessions');
  await writeFile(root, 'not a directory');
  const storage = new AsyncStorage(join(dir, 'store.sqlite'));
  const sync = new PiSync(storage, { roots: [root] });
  try {
    await sync.scan();
    const failure = (await storage.getPiSyncState())?.failures?.[0];
    assert.equal(failure?.root, root);
    assert.match(failure?.error ?? '', /ENOTDIR/);
    assert.match(failure?.error ?? '', /sessions/);
    await rm(root);
    await mkdir(root);
    await writeFile(join(root, 'ok.jsonl'), session('ok'));
    await sync.scan('failed', { root });
    assert.equal((await storage.getPiSyncState())?.failed, 0);
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('sync import failures keep their storage cause and recover on source retry', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-sync-import-failure-')));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const path = join(root, 'ok.jsonl');
  await writeFile(path, session('ok'));
  const storage = new AsyncStorage(join(dir, 'store.sqlite'));
  const sync = new PiSync(storage, { roots: [root] });
  const original = storage.activatePiGeneration.bind(storage);
  try {
    storage.activatePiGeneration = async () => {
      throw new Error('isolated storage activation failure');
    };
    await sync.scan();
    const failure = (await storage.getPiSyncState())?.failures?.[0];
    assert.equal(failure?.path, path);
    assert.match(failure?.error ?? '', /isolated storage activation failure/);
    storage.activatePiGeneration = original;
    await sync.scan('failed', { root, path });
    assert.equal((await storage.getPiSyncState())?.failed, 0);
    assert.equal((await storage.listPiSourceRefs())[0]?.sessionId, 'ok');
  } finally {
    storage.activatePiGeneration = original;
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a scan triggered from an expired read scope still imports its session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-sync-detached-scan-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  await writeFile(join(root, 'ok.jsonl'), session('ok'));
  const storage = new AsyncStorage(join(dir, 'store.sqlite'));
  const sync = new PiSync(storage, { roots: [root] });
  try {
    const expired = new AbortController();
    expired.abort(new ReadDeadlineError());
    await readScope.run(expired.signal, () => sync.scan());
    const state = await storage.getPiSyncState();
    assert.equal(state?.phase, 'idle');
    assert.equal(state?.failed, 0);
    assert.equal(state?.error, null);
    assert.deepEqual(
      (await storage.listPiSourceRefs()).map((source) => source.sessionId),
      ['ok'],
    );
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a page request abort during a priority scan does not become a sync failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-sync-detached-priority-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  await writeFile(join(root, 'ok.jsonl'), session('ok'));
  const storage = new AsyncStorage(join(dir, 'store.sqlite'));
  const sync = new PiSync(storage, { roots: [root] });
  const originalSetState = storage.setPiSyncState.bind(storage);
  const originalRefs = storage.listPiSourceRefs.bind(storage);
  const settled = Promise.withResolvers<void>();
  const deadline = new AbortController();
  let armed = false;
  try {
    sync.start();
    await sync.scan();
    storage.setPiSyncState = async (state) => {
      const result = await originalSetState(state);
      if (state.phase === 'idle' || state.phase === 'failed') settled.resolve();
      return result;
    };
    // Abort exactly when the background priority scan reaches storage, like the page's
    // read deadline expiring after prioritizeSession() started its detached scan.
    storage.listPiSourceRefs = () => {
      if (!armed) {
        armed = true;
        deadline.abort(new ReadDeadlineError());
      }
      return originalRefs();
    };
    readScope.run(deadline.signal, () => sync.prioritizeSession('ok'));
    await settled.promise;
    const state = await storage.getPiSyncState();
    assert.equal(state?.phase, 'idle');
    assert.equal(state?.failed, 0);
    assert.equal(state?.error, null);
  } finally {
    storage.setPiSyncState = originalSetState;
    storage.listPiSourceRefs = originalRefs;
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('sync skips all-NUL crash-hole lines, warns, and imports surrounding valid turns', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-sync-nul-line-')));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const filePath = join(root, 'crashed.jsonl');
  const header = JSON.stringify({ type: 'session', version: 3, id: 'nul-session' });
  const user = JSON.stringify({
    type: 'message',
    id: 'u1',
    parentId: null,
    timestamp: '2026-12-19T13:36:58.000Z',
    message: { role: 'user', content: 'hello' },
  });
  const assistant = JSON.stringify({
    type: 'message',
    id: 'a1',
    parentId: 'u1',
    timestamp: '2026-12-19T15:14:16.000Z',
    message: {
      role: 'assistant',
      provider: 'openai',
      model: 'gpt-5',
      content: [{ type: 'text', text: 'recovered' }],
    },
  });
  await writeFile(
    filePath,
    Buffer.concat([
      Buffer.from(`${header}\n${user}\n`),
      Buffer.alloc(1396, 0),
      Buffer.from(`\n${assistant}\n`),
      Buffer.alloc(128, 0),
    ]),
  );
  const warnings: string[] = [];
  const storage = new AsyncStorage(join(dir, 'store.sqlite'));
  const sync = new PiSync(storage, {
    roots: [root],
    onWarning: (message) => warnings.push(message),
  });
  try {
    await sync.scan();
    const state = await storage.getPiSyncState();
    assert.equal(state?.phase, 'idle');
    assert.equal(state?.failed, 0);
    assert.equal(state?.error, null);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? '', /line 3/);
    assert.match(warnings[0] ?? '', /crashed\.jsonl/);
    const records = await storage.list(['nul-session']);
    assert.equal(records.length, 1);
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('unchanged synced files do not re-emit skipped-NUL warnings on full re-verification, while newly appended NUL lines warn again', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-sync-nul-dedup-')));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const legacyPath = join(root, 'legacy-nul.jsonl');
  const modernPath = join(root, 'modern-nul.jsonl');
  await writeFile(
    legacyPath,
    Buffer.concat([
      Buffer.from(`${JSON.stringify({ type: 'session', version: 1, id: 'legacy-nul' })}\n`),
      Buffer.from(
        `${JSON.stringify({ type: 'message', message: { role: 'user', content: 'hi' } })}\n`,
      ),
      Buffer.alloc(128, 0),
      Buffer.from(
        `\n${JSON.stringify({
          type: 'message',
          message: {
            role: 'assistant',
            provider: 'openai',
            model: 'gpt-5',
            content: [{ type: 'text', text: 'ok' }],
          },
        })}\n`,
      ),
    ]),
  );
  await writeFile(
    modernPath,
    Buffer.concat([
      Buffer.from(`${JSON.stringify({ type: 'session', version: 3, id: 'modern-nul' })}\n`),
      Buffer.from(
        `${JSON.stringify({
          type: 'message',
          id: 'u1',
          parentId: null,
          timestamp: '2026-12-19T13:36:58.000Z',
          message: { role: 'user', content: 'hi' },
        })}\n`,
      ),
      Buffer.alloc(128, 0),
      Buffer.from(
        `\n${JSON.stringify({
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: '2026-12-19T13:37:00.000Z',
          message: {
            role: 'assistant',
            provider: 'openai',
            model: 'gpt-5',
            content: [{ type: 'text', text: 'ok' }],
          },
        })}\n`,
      ),
    ]),
  );
  const warnings: string[] = [];
  const storage = new AsyncStorage(join(dir, 'store.sqlite'));
  const firstSync = new PiSync(storage, {
    roots: [root],
    onWarning: (message) => warnings.push(message),
  });
  let secondSync: PiSync | undefined;
  try {
    await firstSync.scan();
    assert.equal(warnings.length, 2);
    assert.ok(
      warnings.some((item) => item.includes('legacy-nul.jsonl') && item.includes('line 3')),
    );
    assert.ok(
      warnings.some((item) => item.includes('modern-nul.jsonl') && item.includes('line 3')),
    );

    // Bump mtime without changing bytes and start a fresh PiSync to force full re-verification.
    const bumped = new Date(Date.now() + 60_000);
    await utimes(legacyPath, bumped, bumped);
    await utimes(modernPath, bumped, bumped);
    warnings.length = 0;
    secondSync = new PiSync(storage, {
      roots: [root],
      onWarning: (message) => warnings.push(message),
    });
    await secondSync.scan();
    assert.deepEqual(warnings, []);

    // Appending a new NUL crash line + valid turn must still emit a fresh warning for the new line.
    await appendFile(
      modernPath,
      Buffer.concat([
        Buffer.alloc(64, 0),
        Buffer.from(
          `\n${JSON.stringify({
            type: 'message',
            id: 'u2',
            parentId: 'a1',
            timestamp: '2026-12-19T13:38:00.000Z',
            message: { role: 'user', content: 'again' },
          })}\n${JSON.stringify({
            type: 'message',
            id: 'a2',
            parentId: 'u2',
            timestamp: '2026-12-19T13:38:05.000Z',
            message: {
              role: 'assistant',
              provider: 'openai',
              model: 'gpt-5',
              content: [{ type: 'text', text: 'ok2' }],
            },
          })}\n`,
        ),
      ]),
    );
    await secondSync.scan();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? '', /line 5/);
    assert.match(warnings[0] ?? '', /modern-nul\.jsonl/);
  } finally {
    await secondSync?.stop();
    await firstSync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('configuredPiMaxFileBytes defaults to 2 GiB, accepts LOOM_PI_MAX_FILE_BYTES, and rejects invalid values', () => {
  assert.equal(defaultPiMaxFileBytes, 2 * 1024 * 1024 * 1024);
  assert.equal(configuredPiMaxFileBytes({}), defaultPiMaxFileBytes);
  assert.equal(configuredPiMaxFileBytes({ LOOM_PI_MAX_FILE_BYTES: '' }), defaultPiMaxFileBytes);
  assert.equal(configuredPiMaxFileBytes({ LOOM_PI_MAX_FILE_BYTES: '1048576' }), 1048576);
  assert.equal(formatByteSize(defaultPiMaxFileBytes), '2 GiB');
  assert.equal(formatByteSize(512 * 1024 * 1024), '512 MiB');
  for (const raw of ['0', '-10', '1.5', 'abc', '9007199254740992']) {
    assert.throws(
      () => configuredPiMaxFileBytes({ LOOM_PI_MAX_FILE_BYTES: raw }),
      /LOOM_PI_MAX_FILE_BYTES/,
    );
  }
});

test('sync reports an explicit size-limit failure distinct from outside-sync-root errors', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-sync-size-limit-')));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const path = join(root, 'big.jsonl');
  await writeFile(path, session('big'));
  const storage = new AsyncStorage(join(dir, 'store.sqlite'));
  const strict = new PiSync(storage, { roots: [root], maxFileBytes: 32 });
  const relaxed = new PiSync(storage, { roots: [root], maxFileBytes: 4096 });
  try {
    await strict.scan();
    const failure = (await storage.getPiSyncState())?.failures?.[0];
    assert.equal(failure?.path, path);
    assert.match(failure?.error ?? '', /File exceeds limit \(.*> 32 B\)/);
    assert.doesNotMatch(failure?.error ?? '', /outside sync root/);
    await relaxed.scan();
    assert.equal((await storage.getPiSyncState())?.failed, 0);
  } finally {
    await strict.stop();
    await relaxed.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a shared file worker crash surfaces the exit reason and does not cascade to the next source', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-sync-worker-crash-')));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const makeSession = (id: string) =>
    `${JSON.stringify({ type: 'session', version: 3, id })}\n${JSON.stringify({
      type: 'message',
      id: 'u1',
      parentId: null,
      timestamp: '2026-12-20T00:00:00.000Z',
      message: { role: 'user', content: 'hi' },
    })}\n${JSON.stringify({
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp: '2026-12-20T00:00:01.000Z',
      message: {
        role: 'assistant',
        provider: 'openai',
        model: 'gpt-5',
        content: [{ type: 'text', text: 'ok' }],
      },
    })}\n`;
  const first = join(root, 'a-first.jsonl');
  const second = join(root, 'b-second.jsonl');
  await writeFile(first, makeSession('first-session'));
  await writeFile(second, makeSession('second-session'));
  const storage = new AsyncStorage(join(dir, 'store.sqlite'));
  const sync = new PiSync(storage, { roots: [root] });
  const originalImport = storage.importPiRequests.bind(storage);
  let crashedOnce = false;
  try {
    // Kill the shared file worker mid-import on the first candidate, simulating an OOM exit.
    storage.importPiRequests = async (inputs) => {
      if (!crashedOnce) {
        crashedOnce = true;
        const worker = (
          sync as unknown as {
            fileWorker?: { worker: import('node:worker_threads').Worker };
          }
        ).fileWorker?.worker;
        assert.ok(worker, 'expected shared file worker to be active');
        await worker.terminate();
      }
      return originalImport(inputs);
    };
    await sync.scan();
    const state = await storage.getPiSyncState();
    assert.equal(state?.failed, 1, `only the crashed source should fail: ${JSON.stringify(state)}`);
    assert.equal(state?.completed, 1, 'the subsequent source must succeed on a fresh worker');
    assert.match(state?.failures?.[0]?.error ?? '', /Pi sync file worker exited/);
    // Retrying the failed source now succeeds cleanly.
    await sync.scan('failed');
    const recovered = await storage.getPiSyncState();
    assert.equal(recovered?.failed, 0);
    assert.equal(recovered?.phase, 'idle');
    assert.deepEqual((await storage.listPiSourceRefs()).map((item) => item.sessionId).sort(), [
      'first-session',
      'second-session',
    ]);
  } finally {
    storage.importPiRequests = originalImport;
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('full scan demotes deleted corrupt-file failures and failed retry clears them while keeping live evidence', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-sync-deleted-failures-')));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const first = join(root, 'first.jsonl');
  const second = join(root, 'second.jsonl');
  const third = join(root, 'third.jsonl');
  for (const path of [first, second, third]) await writeFile(path, '{not json}\n');
  const storage = new AsyncStorage(join(dir, 'store.sqlite'));
  const sync = new PiSync(storage, { roots: [root] });
  try {
    await sync.scan();
    const initial = await storage.getPiSyncState();
    assert.equal(initial?.phase, 'failed');
    assert.equal(initial?.failed, 3);
    const secondError = initial?.failures?.find((item) => item.path === second)?.error;
    const thirdError = initial?.failures?.find((item) => item.path === third)?.error;
    assert.match(secondError ?? '', /invalid-json/);
    assert.match(thirdError ?? '', /invalid-json/);

    await rm(first);
    await sync.scan();
    const afterFull = await storage.getPiSyncState();
    assert.equal(afterFull?.phase, 'failed');
    assert.equal(afterFull?.failed, 2);
    assert.equal(afterFull?.failures?.find((item) => item.path === first)?.status, 'pending');
    assert.equal(afterFull?.failures?.find((item) => item.path === second)?.status, 'failed');
    assert.equal(afterFull?.failures?.find((item) => item.path === third)?.status, 'failed');
    assert.equal(afterFull?.failures?.find((item) => item.path === second)?.error, secondError);
    assert.equal(afterFull?.failures?.find((item) => item.path === third)?.error, thirdError);

    await rm(second);
    await sync.scan('failed', { root, path: second });
    const afterRetry = await storage.getPiSyncState();
    assert.equal(afterRetry?.phase, 'failed');
    assert.equal(afterRetry?.failed, 1);
    assert.equal(
      afterRetry?.failures?.some((item) => item.path === second),
      false,
    );
    assert.equal(afterRetry?.failures?.find((item) => item.path === first)?.status, 'pending');
    assert.equal(afterRetry?.failures?.find((item) => item.path === third)?.status, 'pending');
    assert.equal(afterRetry?.failures?.find((item) => item.path === third)?.error, thirdError);

    await rm(third);
    await sync.scan('failed');
    const repaired = await storage.getPiSyncState();
    assert.equal(repaired?.phase, 'idle');
    assert.equal(repaired?.failed, 0);
    assert.equal(repaired?.error, null);
    assert.deepEqual(repaired?.failures, []);
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('removing a configured sync root drops its retained failure and keeps active root failures', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-sync-removed-root-')));
  const removedRoot = join(dir, 'removed');
  const keptRoot = join(dir, 'kept');
  await mkdir(removedRoot);
  await mkdir(keptRoot);
  const removedPath = join(removedRoot, 'bad.jsonl');
  const keptPath = join(keptRoot, 'bad.jsonl');
  await writeFile(removedPath, '{not json}\n');
  await writeFile(keptPath, '{not json}\n');
  const storage = new AsyncStorage(join(dir, 'store.sqlite'));
  const sync = new PiSync(storage, { roots: [removedRoot, keptRoot] });
  let next: PiSync | undefined;
  try {
    await sync.scan();
    const initial = await storage.getPiSyncState();
    assert.equal(initial?.failed, 2);
    await sync.stop();

    next = new PiSync(storage, { roots: [keptRoot] });
    await next.scan('failed');
    const afterRemoval = await storage.getPiSyncState();
    assert.equal(afterRemoval?.phase, 'failed');
    assert.equal(afterRemoval?.failed, 1);
    assert.deepEqual(
      afterRemoval?.failures?.map((item) => item.root),
      [keptRoot],
    );
    assert.match(afterRemoval?.failures?.[0]?.error ?? '', /invalid-json/);

    await writeFile(keptPath, session('kept'));
    await next.scan();
    const repaired = await storage.getPiSyncState();
    assert.equal(repaired?.phase, 'idle');
    assert.equal(repaired?.failed, 0);
    assert.equal(repaired?.error, null);
    assert.deepEqual(repaired?.failures, []);
  } finally {
    await next?.stop();
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('targeted scan on another root keeps retained absent failures non-blocking', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-sync-absent-multi-root-')));
  const rootA = join(dir, 'root-a');
  const rootB = join(dir, 'root-b');
  await mkdir(rootA);
  await mkdir(rootB);
  const badA = join(rootA, 'bad.jsonl');
  const okB = join(rootB, 'ok.jsonl');
  await writeFile(badA, '{not json}\n');
  await writeFile(okB, session('ok-b'));
  const storage = new AsyncStorage(join(dir, 'store.sqlite'));
  const sync = new PiSync(storage, { roots: [rootA, rootB] });
  try {
    await sync.scan();
    assert.equal((await storage.getPiSyncState())?.failed, 1);

    // Delete the broken file in rootA and run a full scan -> retained diagnostic, failed=0, idle
    await rm(badA);
    await sync.scan();
    const afterDelete = await storage.getPiSyncState();
    assert.equal(afterDelete?.phase, 'idle');
    assert.equal(afterDelete?.failed, 0);
    assert.equal(afterDelete?.failures?.length, 1);
    assert.equal(afterDelete?.failures?.[0]?.absent, true);

    // Run a targeted scan touching only rootB -> rootA's absent failure must NOT resurrect as failed
    await sync.scan('all', { root: rootB, path: okB, allowCleanedSession: true });
    const afterPartial = await storage.getPiSyncState();
    assert.equal(afterPartial?.phase, 'idle');
    assert.equal(afterPartial?.failed, 0);
    assert.equal(afterPartial?.error, null);
    assert.equal(afterPartial?.failures?.[0]?.absent, true);
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('status() re-reads final idle state instead of reporting false interruption when scan finishes mid-poll', async () => {
  let reads = 0;
  let releaseFirstRead!: () => void;
  const firstReadGate = new Promise<void>((resolve) => {
    releaseFirstRead = resolve;
  });
  let finishRun!: () => void;
  const runDone = new Promise<void>((resolve) => {
    finishRun = resolve;
  });

  const fakeStorage = {
    async getPiSyncState() {
      reads++;
      if (reads === 1) {
        await firstReadGate;
        return { phase: 'scanning' as const, completed: 0, failed: 0, error: null, failures: [] };
      }
      return { phase: 'idle' as const, completed: 1, failed: 0, error: null, failures: [] };
    },
  } as unknown as AsyncStorage;

  const sync = new PiSync(fakeStorage, { roots: [] });
  const internal = sync as unknown as { running: Promise<void> | undefined };
  internal.running = runDone;

  const statusPromise = sync.status();
  // Simulate the scan finishing and clearing `this.running` before the first getPiSyncState resolves.
  internal.running = undefined;
  finishRun();
  releaseFirstRead();

  const state = await statusPromise;
  assert.equal(state?.phase, 'idle');
  assert.equal(state?.completed, 1);
  assert.equal(state?.error, null);
  assert.equal(reads, 2);
});
