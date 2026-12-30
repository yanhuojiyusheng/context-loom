import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  appendFile,
  link,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { AsyncStorage } from '../src/async-storage.ts';
import { segmentFingerprint } from '../src/pi-integrity.ts';
import { canReuseVerifiedFile, isInsideSyncRoot } from '../src/pi-sync.ts';
import { LegacyPiSync as PiSync } from './pi-sync-legacy.ts';

test('ignores subagent artifacts while reporting malformed ordinary sessions', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-pi-artifacts-')));
  const artifacts = join(dir, 'subagent-artifacts');
  await mkdir(artifacts);
  await writeFile(join(artifacts, 'scout_transcript.jsonl'), '{"role":"assistant"}\n');
  await writeFile(join(dir, 'good.jsonl'), header('good') + entry('one'));
  const bad = join(dir, 'bad.jsonl');
  await writeFile(bad, '{"type":"session"}\n');
  const store = new AsyncStorage(join(dir, 'store.sqlite'));
  const sync = new PiSync(store, { roots: [dir] });
  try {
    await sync.scan();
    const state = await store.getPiSyncState();
    assert.equal(state?.failed, 1);
    assert.deepEqual(
      state?.failures?.map((item) => item.path),
      [bad],
    );
    assert.equal((await store.listPiSourceRefs())[0]?.sessionId, 'good');
    await store.setPiSyncState({
      phase: 'failed',
      completed: 0,
      failed: 1,
      error: 'One or more sources could not be synced',
      failures: [{ root: dir, path: join(artifacts, 'scout_transcript.jsonl') }],
    });
    await sync.scan('failed');
    assert.equal((await store.getPiSyncState())?.failed, 0);
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('applies the file limit independently to each sync root', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-roots-limit-'));
  const roots = [join(dir, 'one'), join(dir, 'two')];
  for (const root of roots) await mkdir(root);
  for (const [index, root] of roots.entries()) {
    for (const suffix of ['a', 'b']) {
      const id = `${index}-${suffix}`;
      await writeFile(join(root, `${id}.jsonl`), header(id) + entry(id));
    }
  }
  const store = new AsyncStorage(join(dir, 'store.sqlite'));
  const sync = new PiSync(store, { roots, maxFiles: 3 });
  try {
    await sync.scan();
    assert.equal((await store.getPiSyncState())?.failed, 0);
    assert.deepEqual((await store.listPiSourceRefs()).map((source) => source.sessionId).sort(), [
      '0-a',
      '0-b',
      '1-a',
      '1-b',
    ]);
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an over-limit root imports discovered files while reporting an incomplete scan', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-partial-limit-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  for (const id of ['a', 'b']) await writeFile(join(root, `${id}.jsonl`), header(id) + entry(id));
  const store = new AsyncStorage(join(dir, 'store.sqlite'));
  const sync = new PiSync(store, { roots: [root], maxFiles: 1 });
  try {
    await sync.scan();
    assert.equal((await store.getPiSyncState())?.phase, 'failed');
    assert.equal((await store.listPiSourceRefs()).length, 1);
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an over-limit root fails without marking earlier sources missing and recovers after removal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-over-limit-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const first = join(root, 'a.jsonl');
  const second = join(root, 'b.jsonl');
  await writeFile(first, header('a') + entry('a'));
  const store = new AsyncStorage(join(dir, 'store.sqlite'));
  const sync = new PiSync(store, { roots: [root], maxFiles: 1 });
  try {
    await sync.scan();
    await writeFile(second, header('b') + entry('b'));
    await sync.scan();
    assert.equal((await store.getPiSyncState())?.phase, 'failed');
    assert.equal(
      (await store.listPiSources()).find((source) => source.sessionId === 'a')?.status,
      'available',
    );
    await rm(second);
    await sync.scan();
    assert.equal((await store.getPiSyncState())?.phase, 'idle');
    assert.equal(
      (await store.listPiSources()).find((source) => source.sessionId === 'a')?.status,
      'available',
    );
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('imports the currently requested session before other discovered sessions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-priority-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const store = new AsyncStorage(join(dir, 'store.db'));
  const sync = new PiSync(store, { roots: [root] });
  const imported: string[] = [];
  const original = store.putPiSource.bind(store);
  store.putPiSource = async (source) => {
    imported.push(source.sessionId);
    return original(source);
  };
  try {
    await writeFile(join(root, 'a.jsonl'), header('a') + entry('a1'));
    await writeFile(join(root, 'b.jsonl'), header('b') + entry('b1'));
    sync.prioritizeSession('b');
    await sync.scan();
    assert.deepEqual(imported.slice(0, 2), ['b', 'a']);
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('imports recent files before older files after the active session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-recent-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const store = new AsyncStorage(join(dir, 'store.db'));
  const sync = new PiSync(store, { roots: [root] });
  const imported: string[] = [];
  const original = store.putPiSource.bind(store);
  store.putPiSource = async (source) => {
    imported.push(source.sessionId);
    return original(source);
  };
  try {
    for (const [name, time] of [
      ['old', 1000],
      ['recent', 3000],
      ['active', 2000],
    ] as const) {
      const path = join(root, `${name}.jsonl`);
      await writeFile(path, header(name) + entry(`${name}1`));
      await utimes(path, time, time);
    }
    sync.prioritizeSession('active');
    await sync.scan();
    assert.deepEqual(imported, ['active', 'recent', 'old']);
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a request starts a targeted sync between six-hour scans', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-idle-priority-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const store = new AsyncStorage(join(dir, 'store.db'));
  const sync = new PiSync(store, { roots: [root] });
  try {
    await writeFile(join(root, 'a.jsonl'), header('a') + entry('a1'));
    await writeFile(join(root, 'b.jsonl'), header('b') + entry('b1'));
    sync.start();
    await sync.scan();
    const refs = await store.listPiSourceRefs();
    const idA = String(refs.find((source) => source.sessionId === 'a')?.id);
    const idB = String(refs.find((source) => source.sessionId === 'b')?.id);
    await appendFile(join(root, 'a.jsonl'), entry('a2', 'a1'));
    await appendFile(join(root, 'b.jsonl'), entry('b2', 'b1'));
    const waitFor = async (session: string, entryId: string) => {
      for (let i = 0; i < 500; i++) {
        const source = (await store.listPiSourceRefs()).find((item) => item.sessionId === session);
        if (
          source &&
          (await store.listPiEntries(String(source.id))).some((item) => item.id === entryId)
        )
          return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Timed out waiting for ${session}`);
    };
    sync.prioritizeSession('b');
    await waitFor('b', 'b2');
    assert.deepEqual(
      (await store.listPiEntries(idB)).map((item) => item.id),
      ['b1', 'b2'],
    );
    assert.deepEqual(
      (await store.listPiEntries(idA)).map((item) => item.id),
      ['a1'],
    );
    await writeFile(join(root, 'new.jsonl'), header('new') + entry('new1'));
    sync.prioritizeSession('new');
    await waitFor('new', 'new1');
    const newSource = (await store.listPiSourceRefs()).find((source) => source.sessionId === 'new');
    assert.ok(newSource);
    assert.deepEqual(
      (await store.listPiEntries(String(newSource.id))).map((item) => item.id),
      ['new1'],
    );
    for (let i = 0; i < 500; i++) {
      const state = await store.getPiSyncState();
      if (state?.phase === 'idle') {
        assert.equal(state.completed, 2);
        break;
      }
      if (i === 499) throw new Error('Priority sync did not finish');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await sync.scan();
    assert.deepEqual(
      (await store.listPiEntries(idA)).map((item) => item.id),
      ['a1', 'a2'],
    );
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a repeated request during an active sync schedules another sync', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-repeat-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'session.jsonl');
  const store = new AsyncStorage(join(dir, 'store.db'));
  const sync = new PiSync(store, { roots: [root] });
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  try {
    await writeFile(file, header('s') + entry('a'));
    sync.start();
    await sync.scan();
    const id = String((await store.listPiSourceRefs())[0]!.id);
    await appendFile(file, entry('b', 'a'));
    const original = store.mergePiGeneration.bind(store);
    let blocked = false;
    store.mergePiGeneration = async (...args) => {
      if (!blocked) {
        blocked = true;
        entered();
        await gate;
      }
      return original(...args);
    };
    sync.prioritizeSession('s');
    await waiting;
    await appendFile(file, entry('c', 'b'));
    sync.prioritizeSession('s');
    release();
    for (let i = 0; i < 600; i++) {
      const ids = (await store.listPiEntries(id)).map((item) => item.id);
      if (ids.includes('c')) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('repeated request did not sync its later history');
  } finally {
    release();
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('multiple sessions requested during an active scan are all synchronized', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-priority-queue-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const store = new AsyncStorage(join(dir, 'store.db'));
  const sync = new PiSync(store, { roots: [root] });
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  try {
    for (const id of ['a', 'b', 'c'])
      await writeFile(join(root, `${id}.jsonl`), header(id) + entry(`${id}1`));
    sync.start();
    await sync.scan();
    const refs = await store.listPiSourceRefs();
    for (const id of ['a', 'b', 'c'])
      await appendFile(join(root, `${id}.jsonl`), entry(`${id}2`, `${id}1`));
    const original = store.mergePiGeneration.bind(store);
    let blocked = false;
    store.mergePiGeneration = async (...args) => {
      if (!blocked) {
        blocked = true;
        entered();
        await gate;
      }
      return original(...args);
    };
    sync.prioritizeSession('a');
    await waiting;
    sync.prioritizeSession('b');
    sync.prioritizeSession('c');
    release();
    for (let i = 0; i < 1000; i++) {
      const entries = await Promise.all(refs.map((ref) => store.listPiEntries(String(ref.id))));
      if (
        ['a', 'b', 'c'].every((id) =>
          entries[refs.findIndex((ref) => ref.sessionId === id)]?.some(
            (item) => item.id === `${id}2`,
          ),
        )
      )
        return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('queued sessions were not all synchronized');
  } finally {
    release();
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a newly active known session imports before the remaining file scan finishes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-active-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const store = new AsyncStorage(join(dir, 'store.db'));
  const sync = new PiSync(store, { roots: [root] });
  let releaseA!: () => void;
  let releaseC!: () => void;
  let enteredA!: () => void;
  let enteredC!: () => void;
  const gateA = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  const gateC = new Promise<void>((resolve) => {
    releaseC = resolve;
  });
  const atA = new Promise<void>((resolve) => {
    enteredA = resolve;
  });
  const atC = new Promise<void>((resolve) => {
    enteredC = resolve;
  });
  try {
    for (const id of ['a', 'b', 'c'])
      await writeFile(join(root, `${id}.jsonl`), header(id) + entry(`${id}1`));
    await sync.scan();
    const refs = await store.listPiSourceRefs();
    const idB = String(refs.find((item) => item.sessionId === 'b')?.id);
    await appendFile(join(root, 'b.jsonl'), entry('b2', 'b1'));
    const original = store.listPiGenerations.bind(store);
    let unrelated = 0;
    store.listPiGenerations = async (id) => {
      if (id !== idB && ++unrelated === 1) {
        enteredA();
        await gateA;
      } else if (id !== idB && unrelated === 2) {
        enteredC();
        await gateC;
      }
      return original(id);
    };
    const scan = sync.scan();
    await atA;
    sync.prioritizeSession('b');
    releaseA();
    await atC;
    assert.deepEqual(
      (await store.listPiEntries(idB)).map((entry) => entry.id),
      ['b1', 'b2'],
    );
    releaseC();
    await scan;
  } finally {
    releaseA();
    releaseC();
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a newly discovered duplicate prevents early priority import', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-priority-conflict-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const store = new AsyncStorage(join(dir, 'store.db'));
  const sync = new PiSync(store, { roots: [root] });
  let release!: () => void;
  let entered!: () => void;
  let releaseSecond!: () => void;
  let enteredSecond!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  const secondWaiting = new Promise<void>((resolve) => {
    enteredSecond = resolve;
  });
  try {
    await writeFile(join(root, 'a.jsonl'), header('a') + entry('a1'));
    await writeFile(join(root, 'b.jsonl'), header('b') + entry('b1'));
    await sync.scan();
    const idB = String((await store.listPiSourceRefs()).find((item) => item.sessionId === 'b')?.id);
    await appendFile(join(root, 'b.jsonl'), entry('b2', 'b1'));
    await writeFile(join(root, 'duplicate.jsonl'), header('b') + entry('duplicate'));
    const original = store.listPiGenerations.bind(store);
    let calls = 0;
    store.listPiGenerations = async (id) => {
      calls++;
      if (calls === 1) {
        entered();
        await gate;
      } else if (calls === 2) {
        enteredSecond();
        await secondGate;
      }
      return original(id);
    };
    const scan = sync.scan();
    await waiting;
    sync.prioritizeSession('b');
    release();
    await secondWaiting;
    assert.deepEqual(
      (await store.listPiEntries(idB)).map((entry) => entry.id),
      ['b1'],
    );
    releaseSecond();
    await scan;
    const sources = (await store.listPiSources()).filter((source) => source.sessionId === 'b');
    assert.equal(sources.length, 2);
    assert.ok((await store.getPiSyncState())!.failed > 0);
    assert.deepEqual(
      (await store.listPiEntries(idB)).map((entry) => entry.id),
      ['b1', 'b2'],
    );
  } finally {
    release();
    releaseSecond();
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('verified metadata can be reused only within 24 hours without changes', () => {
  const saved = { identity: '1:2', size: 100, mtimeMs: 20, ctimeMs: 30, checkedAt: 1000 };
  assert.equal(canReuseVerifiedFile(saved, saved, 1000 + 24 * 60 * 60 * 1000 - 1), true);
  assert.equal(canReuseVerifiedFile(saved, saved, 1000 + 24 * 60 * 60 * 1000), false);
  assert.equal(canReuseVerifiedFile(saved, saved, 999), false);
  for (const changed of [{ identity: '1:3' }, { size: 101 }, { mtimeMs: 21 }, { ctimeMs: 31 }])
    assert.equal(canReuseVerifiedFile(saved, { ...saved, ...changed }, 2000), false);
});

test('repeated appends persist segmented checkpoints', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-fast-sync-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'session.jsonl');
  const store = new AsyncStorage(join(dir, 'store.db'));
  const sync = new PiSync(store, { roots: [root] });
  try {
    await writeFile(file, header('s') + entry('a'));
    await sync.scan();
    const sourceId = String((await store.listPiSourceRefs())[0]!.id);
    await appendFile(file, entry('b', 'a'));
    await sync.scan();
    let current = (await store.listPiGenerations(sourceId)).find((item) => item.active)!;
    assert.equal(current.checkpoint?.segments?.length, 2);
    assert.match(current.checkpoint!.hash, /^segments:/);
    await appendFile(file, entry('c', 'b'));
    await sync.scan();
    current = (await store.listPiGenerations(sourceId)).find((item) => item.active)!;
    assert.equal(current.checkpoint?.segments?.length, 3);
    assert.deepEqual(
      (await store.listPiEntries(sourceId)).map((item) => item.id),
      ['a', 'b', 'c'],
    );
    await store.hidePiSession('s');
    assert.equal(await sync.establishHideBaseline(sourceId), true);
    await appendFile(file, entry('d', 'c'));
    await sync.scan();
    assert.equal((await store.listHiddenPiSessions()).length, 0);
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('detects a rewritten prefix immediately even when the file also grows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-periodic-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'session.jsonl');
  const store = new AsyncStorage(join(dir, 'store.db'));
  const sync = new PiSync(store, { roots: [root] });
  const originalNow = Date.now;
  try {
    await writeFile(file, header('s') + entry('a'));
    await sync.scan();
    const id = String((await store.listPiSourceRefs())[0]!.id);
    await appendFile(file, entry('b', 'a'));
    await sync.scan();
    assert.match(
      (await store.listPiGenerations(id)).find((item) => item.active)!.checkpoint!.hash,
      /^segments:/,
    );
    await writeFile(file, header('s') + entry('x') + entry('b', 'x') + entry('c', 'b'));
    await sync.scan();
    assert.deepEqual(
      (await store.listPiEntries(id)).map((item) => item.id),
      ['x', 'b', 'c'],
    );
    assert.doesNotMatch(
      (await store.listPiGenerations(id)).find((item) => item.active)!.checkpoint!.hash,
      /^segments:/,
    );
  } finally {
    Date.now = originalNow;
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('restart reuses a recently verified unchanged file and rechecks a changed file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-restart-cache-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'session.jsonl');
  const store = new AsyncStorage(join(dir, 'store.db'));
  let sync = new PiSync(store, { roots: [root] });
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    await writeFile(file, header('s') + entry('a'));
    await sync.scan();
    const id = String((await store.listPiSourceRefs())[0]!.id);
    const first = (await store.listPiGenerations(id)).find((item) => item.active)!;
    assert.equal((first.checkpoint!.verifiedFile as { checkedAt: number }).checkedAt, now);
    await sync.stop();
    now += 1000;
    sync = new PiSync(store, { roots: [root] });
    await sync.scan();
    const reused = (await store.listPiGenerations(id)).find((item) => item.active)!;
    assert.equal((reused.checkpoint!.verifiedFile as { checkedAt: number }).checkedAt, now - 1000);
    now += 24 * 60 * 60 * 1000;
    await sync.scan();
    const renewed = (await store.listPiGenerations(id)).find((item) => item.active)!;
    assert.equal((renewed.checkpoint!.verifiedFile as { checkedAt: number }).checkedAt, now);
    await sync.stop();
    await writeFile(file, header('s') + entry('x'));
    now += 1000;
    sync = new PiSync(store, { roots: [root] });
    await sync.scan();
    assert.deepEqual(
      (await store.listPiEntries(id)).map((item) => item.id),
      ['x'],
    );
  } finally {
    Date.now = originalNow;
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('restart fully verifies a previously segmented checkpoint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-restart-segment-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'session.jsonl');
  const store = new AsyncStorage(join(dir, 'store.db'));
  let sync = new PiSync(store, { roots: [root] });
  try {
    await writeFile(file, header('s') + entry('a'));
    await sync.scan();
    const id = String((await store.listPiSourceRefs())[0]!.id);
    await appendFile(file, entry('b', 'a'));
    await sync.scan();
    assert.match(
      (await store.listPiGenerations(id)).find((item) => item.active)!.checkpoint!.hash,
      /^segments:/,
    );
    await sync.stop();
    await writeFile(file, header('s') + entry('x') + entry('b', 'x'));
    sync = new PiSync(store, { roots: [root] });
    await sync.scan();
    assert.deepEqual(
      (await store.listPiEntries(id)).map((item) => item.id),
      ['x', 'b'],
    );
    assert.doesNotMatch(
      (await store.listPiGenerations(id)).find((item) => item.active)!.checkpoint!.hash,
      /^segments:/,
    );
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('restart resumes a segmented checkpoint and imports only the appended tail', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-restart-segment-append-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'session.jsonl');
  const store = new AsyncStorage(join(dir, 'store.db'));
  let sync = new PiSync(store, { roots: [root] });
  try {
    await writeFile(file, header('s') + entry('a'));
    await sync.scan();
    const id = String((await store.listPiSourceRefs())[0]!.id);
    await appendFile(file, entry('b', 'a'));
    await sync.scan();
    assert.match(
      (await store.listPiGenerations(id)).find((item) => item.active)!.checkpoint!.hash,
      /^segments:/,
    );
    await sync.stop();
    await appendFile(file, entry('c', 'b'));
    const committed: string[] = [];
    const commit = store.commitPiBatch.bind(store);
    store.commitPiBatch = async (batch) => {
      committed.push(...batch.entries.map((item) => item.id));
      return commit(batch);
    };
    sync = new PiSync(store, { roots: [root] });
    await sync.scan();
    assert.deepEqual(committed, ['c']);
    assert.deepEqual(
      (await store.listPiEntries(id)).map((item) => item.id),
      ['a', 'b', 'c'],
    );
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('restart keeps an unchanged segmented checkpoint without staging a generation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-restart-segment-unchanged-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'session.jsonl');
  const store = new AsyncStorage(join(dir, 'store.db'));
  let sync = new PiSync(store, { roots: [root] });
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    await writeFile(file, header('s') + entry('a'));
    await sync.scan();
    const id = String((await store.listPiSourceRefs())[0]!.id);
    await appendFile(file, entry('b', 'a'));
    await sync.scan();
    const before = (await store.listPiGenerations(id)).find((item) => item.active)!;
    assert.match(before.checkpoint!.hash, /^segments:/);
    await sync.stop();
    now += 24 * 60 * 60 * 1000;
    const committed: string[] = [];
    const commit = store.commitPiBatch.bind(store);
    store.commitPiBatch = async (batch) => {
      committed.push(...batch.entries.map((item) => item.id));
      return commit(batch);
    };
    sync = new PiSync(store, { roots: [root] });
    await sync.scan();
    assert.deepEqual(committed, []);
    const generations = await store.listPiGenerations(id);
    assert.equal(generations.length, 1);
    assert.equal(generations[0]!.checkpoint!.hash, before.checkpoint!.hash);
    assert.deepEqual(
      (await store.listPiEntries(id)).map((item) => item.id),
      ['a', 'b'],
    );
  } finally {
    Date.now = originalNow;
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const header = (id: string) => `${JSON.stringify({ type: 'session', id, version: 3 })}\n`;
const entry = (id: string, parentId: string | null = null) =>
  `${JSON.stringify({ type: 'message', id, parentId, message: { role: 'user', content: id } })}\n`;

async function snapshotInWorker(job: Record<string, unknown>) {
  const worker = new Worker(new URL('../src/pi-sync.ts', import.meta.url), {
    workerData: { piSyncSnapshot: true, job: { maxBytes: 4 * 1024 * 1024, ...job } },
  });
  const entries: { id: string; offset: number }[] = [];
  try {
    const value = await new Promise<{
      parsedBytes: number;
      offset: number;
      hash: string;
      segments?: { offset: number; length: number; hash: string }[];
    }>((resolve, reject) => {
      let done = false;
      worker.on('message', (message) => {
        if (message.batch) {
          entries.push(...message.batch.entries);
          worker.postMessage('continue');
        } else {
          done = true;
          if (message.value) resolve(message.value);
          else reject(new Error(message.detail ?? message.error));
        }
      });
      worker.once('error', reject);
      worker.once('exit', () => {
        if (!done) reject(new Error('Snapshot exited without a result'));
      });
    });
    return { ...value, entries };
  } finally {
    await worker.terminate();
  }
}

for (const version of [2, 3])
  test(`snapshot worker resumes v${version} by parsing only the suffix`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-pi-resume-'));
    const file = join(dir, 'session.jsonl');
    const sessionHeader = { type: 'session', id: 's', version };
    const prefix =
      `${JSON.stringify(sessionHeader)}\n` +
      Array.from({ length: 2000 }, (_, index) => entry(`old-${index}`)).join('');
    const suffix = entry('new', 'old-1999');
    try {
      await writeFile(file, `${prefix}${suffix}{"type":`);
      const job = { path: file, root: dir };
      const whole = await snapshotInWorker(job);
      const result = await snapshotInWorker({
        ...job,
        resumeOffset: Buffer.byteLength(prefix),
        header: sessionHeader,
      });
      assert.equal(result.parsedBytes, Buffer.byteLength(`${suffix}{"type":`));
      assert.equal(result.offset, Buffer.byteLength(prefix + suffix));
      assert.equal(result.hash, whole.hash);
      assert.deepEqual(
        result.entries.map(({ id, offset }) => ({ id, offset })),
        [{ id: 'new', offset: Buffer.byteLength(prefix) }],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

test('snapshot fast resume returns segmented proof for complete appended lines', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-fast-'));
  const file = join(dir, 'session.jsonl');
  const sessionHeader = { type: 'session', id: 's', version: 3 };
  const prefix = header('s') + entry('old');
  const suffix = entry('new', 'old');
  const segments = [
    {
      offset: 0,
      length: Buffer.byteLength(prefix),
      hash: createHash('sha256').update(prefix).digest('hex'),
    },
  ];
  try {
    await writeFile(file, `${prefix}${suffix}{"type":`);
    const result = await snapshotInWorker({
      path: file,
      root: dir,
      header: sessionHeader,
      resumeOffset: Buffer.byteLength(prefix),
      resumeLine: 2,
      fastCheckpoint: {
        segments,
        fingerprint: segmentFingerprint(segments, Buffer.byteLength(prefix)),
      },
    });
    assert.equal(result.parsedBytes, Buffer.byteLength(`${suffix}{"type":`));
    assert.equal(result.offset, Buffer.byteLength(prefix + suffix));
    assert.deepEqual(
      result.entries.map((item) => item.id),
      ['new'],
    );
    assert.equal(result.segments?.length, 2);
    assert.equal(result.hash, `segments:${segmentFingerprint(result.segments!, result.offset)}`);
    await assert.rejects(
      snapshotInWorker({
        path: file,
        root: dir,
        header: sessionHeader,
        resumeOffset: Buffer.byteLength(prefix),
        resumeLine: 2,
        fastCheckpoint: { segments, fingerprint: 'bad' },
      }),
      /Invalid fast checkpoint/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('snapshot rejects a checkpoint inside a line and retains legacy full parsing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-resume-'));
  const file = join(dir, 'session.jsonl');
  try {
    const modernHeader = { type: 'session', id: 's', version: 3 };
    await writeFile(file, header('s') + entry('a'));
    await assert.rejects(
      snapshotInWorker({
        path: file,
        root: dir,
        header: modernHeader,
        resumeOffset: Buffer.byteLength(header('s')) - 1,
      }),
      /complete-line boundary/,
    );
    const legacyHeader = { type: 'session', id: 's', version: 1 };
    const prefix = `${JSON.stringify(legacyHeader)}\n${entry('ignored-id')}`;
    const suffix = `${JSON.stringify({ type: 'compaction', firstKeptEntryId: 1, summary: 'legacy' })}\n`;
    await writeFile(file, prefix + suffix);
    const result = await snapshotInWorker({
      path: file,
      root: dir,
      header: legacyHeader,
      resumeOffset: Buffer.byteLength(prefix),
    });
    assert.equal(result.parsedBytes, Buffer.byteLength(prefix + suffix));
    assert.deepEqual(
      result.entries.map(({ id }) => id),
      ['v1:3'],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('failed-only retry survives restart and leaves healthy files and missing status unchanged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-retry-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const good = join(root, 'good.jsonl');
  const bad = join(root, 'bad.jsonl');
  const database = join(dir, 'store.db');
  let store = new AsyncStorage(database);
  let sync = new PiSync(store, { roots: [root] });
  try {
    await writeFile(good, header('good') + entry('a'));
    await writeFile(bad, '{invalid}\n');
    await sync.scan();
    assert.equal((await store.getPiSyncState())?.failed, 1);
    const source = (await store.listPiSources())[0]!;
    await sync.stop();
    await store.close();
    store = new AsyncStorage(database);
    sync = new PiSync(store, { roots: [root] });
    await rm(good);
    await writeFile(bad, header('fixed') + entry('b'));
    await sync.scan('failed');
    assert.equal((await store.getPiSyncState())?.phase, 'idle');
    assert.equal((await store.getPiSyncState())?.completed, 1);
    assert.equal(
      (await store.listPiSources()).find((item) => item.id === source.id)?.status,
      'available',
    );
    await writeFile(bad, header('fixed') + entry('b') + entry('new', 'b'));
    await sync.scan('failed');
    const repaired = (await store.listPiSources()).find((item) => item.sessionId === 'fixed')!;
    assert.deepEqual(
      (await store.listPiEntries(String(repaired.id))).map((item) => item.id),
      ['b'],
    );
    await sync.scan();
    assert.equal(
      (await store.listPiSources()).find((item) => item.id === source.id)?.status,
      'missing',
    );
    assert.deepEqual(
      (await store.listPiEntries(String(repaired.id))).map((item) => item.id),
      ['b', 'new'],
    );
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('failed-only retry discovers a recovered root without scanning healthy roots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-retry-root-'));
  const healthy = join(dir, 'healthy');
  const missing = join(dir, 'missing');
  await mkdir(healthy);
  await writeFile(join(healthy, 'one.jsonl'), header('healthy') + entry('a'));
  const store = new AsyncStorage(join(dir, 'store.db'));
  const sync = new PiSync(store, { roots: [healthy, missing] });
  try {
    await sync.scan();
    await mkdir(missing);
    await writeFile(join(missing, 'two.jsonl'), header('recovered') + entry('b'));
    await writeFile(join(healthy, 'one.jsonl'), '{broken}\n');
    await sync.scan('failed');
    assert.equal((await store.getPiSyncState())?.phase, 'idle');
    assert.equal((await store.getPiSyncState())?.completed, 1);
    assert.equal((await store.listPiSources()).length, 2);
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('isolated sync imports, retries partial lines and safely replaces rewritten history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-sync-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'one.jsonl');
  const store = new AsyncStorage(join(dir, 'store.db'));
  try {
    await writeFile(file, `${header('s')}${entry('a')}{"type":`);
    const sync = new PiSync(store, { roots: [root], batchEntries: 1 });
    await sync.scan();
    let sources = await store.listPiSources();
    assert.equal(sources.length, 1);
    const id = String(sources[0]!.id);
    const active = (await store.listPiGenerations(id)).find((item) => item.active);
    assert(active?.checkpoint);
    assert.equal(active.checkpoint.line, 2);
    assert.deepEqual(active.checkpoint.segments, [
      { offset: 0, length: active.offset, hash: active.checkpoint.hash },
    ]);
    assert.deepEqual(
      (await store.listPiEntries(id)).map((e) => e.id),
      ['a'],
    );
    await writeFile(file, header('s') + entry('a') + entry('b', 'a'));
    await sync.scan();
    assert.deepEqual(
      (await store.listPiEntries(id)).map((e) => e.id),
      ['a', 'b'],
    );
    await writeFile(file, header('s') + entry('c'));
    await sync.scan();
    assert.deepEqual(
      (await store.listPiEntries(id)).map((e) => e.id),
      ['c'],
    );
    assert.equal((await store.listPiGenerations(id)).length, 1);
    await appendFile(file, '{invalid}\n');
    await sync.scan();
    assert.deepEqual(
      (await store.listPiEntries(id)).map((e) => e.id),
      ['c'],
    );
    assert.equal((await store.getPiSyncState())?.phase, 'failed');
    sources = await store.listPiSources();
    assert.equal(sources.length, 1);
    await sync.stop();
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('append import reuses persisted entries after restart and rejects duplicate suffix IDs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-append-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'session.jsonl');
  const db = join(dir, 'store.db');
  let store = new AsyncStorage(db);
  let sync = new PiSync(store, { roots: [root], batchEntries: 2 });
  try {
    const old = header('s') + Array.from({ length: 5 }, (_, i) => entry(`old-${i}`)).join('');
    await writeFile(file, old);
    await sync.scan();
    const sourceId = String((await store.listPiSources())[0]!.id);
    const checkpointBeforeRestart = (await store.listPiGenerations(sourceId)).find(
      (item) => item.active,
    )?.checkpoint;
    const beforeRestart = checkpointBeforeRestart?.segments;
    assert.equal(checkpointBeforeRestart?.line, 6);
    assert.equal(beforeRestart?.[0]?.length, Buffer.byteLength(old));
    await sync.stop();
    await store.close();
    store = new AsyncStorage(db);
    assert.deepEqual(
      (await store.listPiGenerations(sourceId)).find((item) => item.active)?.checkpoint,
      checkpointBeforeRestart,
    );
    const parsedIds: string[] = [];
    const commit = store.commitPiBatch.bind(store);
    store.commitPiBatch = async (batch) => {
      parsedIds.push(...batch.entries.map((item) => item.id));
      return commit(batch);
    };
    sync = new PiSync(store, { roots: [root], batchEntries: 2 });
    await appendFile(file, entry('new', 'old-4'));
    await sync.scan();
    assert.deepEqual(parsedIds, ['new']);
    assert.equal(
      (await store.listPiGenerations(sourceId)).find((item) => item.active)?.checkpoint?.line,
      7,
    );
    assert.deepEqual(
      (await store.listPiEntries(sourceId)).map((item) => item.id),
      ['old-0', 'old-1', 'old-2', 'old-3', 'old-4', 'new'],
    );
    await appendFile(file, entry('old-0'));
    await sync.scan();
    assert.equal((await store.getPiSyncState())?.phase, 'failed');
    assert.equal((await store.listPiEntries(sourceId)).length, 6);
    parsedIds.length = 0;
    await writeFile(file, header('s') + entry('replacement'));
    await sync.scan();
    assert.deepEqual(parsedIds, ['replacement']);
    assert.deepEqual(
      (await store.listPiEntries(sourceId)).map((item) => item.id),
      ['replacement'],
    );
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('legacy checkpoints without a line count can resume and acquire one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-old-checkpoint-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'session.jsonl');
  const store = new AsyncStorage(join(dir, 'store.db'));
  const sync = new PiSync(store, { roots: [root] });
  try {
    await writeFile(file, `${header('s')}\n${entry('a')}`);
    await sync.scan();
    const id = String((await store.listPiSources())[0]!.id);
    const active = (await store.listPiGenerations(id)).find((item) => item.active);
    assert(active?.checkpoint);
    const { line: _line, ...oldCheckpoint } = active.checkpoint;
    await store.commitPiBatch({
      sourceId: id,
      generation: active.generation,
      expectedOffset: active.offset,
      offset: active.offset,
      entries: [],
      checkpoint: oldCheckpoint,
    });
    await appendFile(file, entry('b', 'a'));
    await sync.scan();
    assert.equal((await store.getPiSyncState())?.phase, 'idle');
    assert.equal(
      (await store.listPiGenerations(id)).find((item) => item.active)?.checkpoint?.line,
      4,
    );
    assert.deepEqual(
      (await store.listPiEntries(id)).map((item) => item.id),
      ['a', 'b'],
    );
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('appending during import preserves the scanned snapshot and imports the tail next time', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-live-append-'));
  const file = join(dir, 'session.jsonl');
  const store = new AsyncStorage(join(dir, 'db.sqlite'));
  const sync = new PiSync(store, { roots: [dir], batchEntries: 1 });
  try {
    await writeFile(file, header('s') + entry('a') + entry('b', 'a'));
    const commit = store.commitPiBatch.bind(store);
    let appended = false;
    store.commitPiBatch = async (batch) => {
      await commit(batch);
      if (!appended) {
        appended = true;
        await appendFile(file, entry('c', 'b'));
      }
    };
    await sync.scan();
    const id = String((await store.listPiSources())[0]!.id);
    assert.equal((await store.getPiSyncState())?.phase, 'idle');
    assert.deepEqual(
      (await store.listPiEntries(id)).map((item) => item.id),
      ['a', 'b'],
    );
    await sync.scan();
    assert.deepEqual(
      (await store.listPiEntries(id)).map((item) => item.id),
      ['a', 'b', 'c'],
    );
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a prefix rewritten during fast import does not activate stale history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-rewrite-during-import-'));
  const file = join(dir, 'session.jsonl');
  const store = new AsyncStorage(join(dir, 'db.sqlite'));
  const sync = new PiSync(store, { roots: [dir], batchEntries: 1 });
  try {
    await writeFile(file, header('s') + entry('a'));
    await sync.scan();
    const id = String((await store.listPiSourceRefs())[0]!.id);
    await appendFile(file, entry('b', 'a'));
    const commit = store.commitPiBatch.bind(store);
    let rewritten = false;
    store.commitPiBatch = async (batch) => {
      await commit(batch);
      if (!rewritten) {
        rewritten = true;
        await writeFile(file, header('s') + entry('x') + entry('b', 'x'));
      }
    };
    await sync.scan();
    assert.equal(rewritten, true);
    assert.deepEqual(
      (await store.listPiEntries(id)).map((item) => item.id),
      ['a'],
    );
    store.commitPiBatch = commit;
    await sync.scan();
    assert.deepEqual(
      (await store.listPiEntries(id)).map((item) => item.id),
      ['x', 'b'],
    );
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('newly appended conversation restores a hidden session after a verified prefix', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-hide-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'session.jsonl');
  const store = new AsyncStorage(join(dir, 'store.db'));
  const sync = new PiSync(store, { roots: [root] });
  try {
    await writeFile(file, header('s') + entry('a'));
    await sync.scan();
    const source = (await store.listPiSources())[0];
    assert.ok(source);
    await store.hidePiSession('s');
    assert.equal(await sync.establishHideBaseline(String(source.id)), true);
    await sync.scan();
    assert.equal((await store.listHiddenPiSessions()).length, 1);
    await appendFile(file, entry('b', 'a'));
    await sync.scan();
    assert.equal((await store.listHiddenPiSessions()).length, 0);
    assert.deepEqual(
      (await store.listPiEntries(String(source.id))).map((item) => item.id),
      ['a', 'b'],
    );
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('retries hidden activity after an unrelated source makes discovery incomplete', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-pi-hide-retry-')));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'session.jsonl');
  const bad = join(root, 'bad.jsonl');
  const store = new AsyncStorage(join(dir, 'store.db'));
  const sync = new PiSync(store, { roots: [root] });
  try {
    await writeFile(file, header('s') + entry('a'));
    await sync.scan();
    const source = (await store.listPiSources())[0];
    assert.ok(source);
    await store.hidePiSession('s');
    assert.equal(await sync.establishHideBaseline(String(source.id)), true);
    await appendFile(file, entry('b', 'a'));
    await writeFile(bad, 'invalid\n');
    await sync.scan();
    assert.equal((await store.listHiddenPiSessions()).length, 1);
    await rm(bad);
    await sync.scan();
    assert.equal((await store.listHiddenPiSessions()).length, 0);
    // Retained diagnostics for an absent file must not invalidate this scan's proof.
    assert.equal((await store.getPiSyncState())?.failures?.[0]?.path, bad);
    assert.equal((await store.getPiSyncState())?.failures?.[0]?.status, 'pending');
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const scenario of [
  'metadata',
  'partial-tail',
  'rewrite',
  'legacy',
  'conflict',
  'missing-hash',
] as const) {
  test(`hidden session remains hidden for ${scenario}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-pi-hide-safe-'));
    const root = join(dir, 'sessions');
    await mkdir(root);
    const file = join(root, 'session.jsonl');
    const store = new AsyncStorage(join(dir, 'store.db'));
    const sync = new PiSync(store, { roots: [root] });
    try {
      const first =
        scenario === 'legacy'
          ? `${JSON.stringify({ type: 'session', id: 's', version: 1 })}\n`
          : header('s');
      const tail = scenario === 'partial-tail' ? entry('b', 'a') : '';
      const split = Math.floor(tail.length / 2);
      await writeFile(file, first + entry('a') + tail.slice(0, split));
      await sync.scan();
      const source = (await store.listPiSources())[0];
      assert.ok(source);
      await store.hidePiSession('s');
      if (scenario !== 'missing-hash')
        assert.equal(await sync.establishHideBaseline(String(source.id)), true);
      if (scenario === 'metadata')
        await appendFile(
          file,
          `${JSON.stringify({ type: 'session_info', id: 'meta', parentId: 'a' })}\n`,
        );
      else if (scenario === 'partial-tail') await appendFile(file, tail.slice(split));
      else if (scenario === 'rewrite')
        await writeFile(file, first + entry('different') + entry('new'));
      else if (scenario === 'conflict') {
        await writeFile(join(root, 'other.jsonl'), header('s') + entry('other'));
        await appendFile(file, entry('new', 'a'));
      } else await appendFile(file, entry('new', 'a'));
      await sync.scan();
      assert.equal((await store.listHiddenPiSessions()).length, 1);
    } finally {
      await sync.stop();
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('imports a history file larger than four MiB', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-sync-large-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const store = new AsyncStorage(join(dir, 'store.db'));
  try {
    const entries = Array.from({ length: 5000 }, (_, index) =>
      JSON.stringify({
        type: 'message',
        id: `entry-${index}`,
        parentId: index ? `entry-${index - 1}` : null,
        message: { role: 'user', content: 'x'.repeat(900) },
      }),
    );
    await writeFile(join(root, 'large.jsonl'), `${header('large')}${entries.join('\n')}\n`);
    await new PiSync(store, { roots: [root] }).scan();
    const sources = await store.listPiSources();
    assert.equal(sources.length, 1);
    assert.equal((await store.listPiEntries(String(sources[0]!.id))).length, entries.length);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('limits batches by bytes as well as entry count', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-sync-batches-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const store = new AsyncStorage(join(dir, 'store.db'));
  const batches: Parameters<AsyncStorage['commitPiBatch']>[0][] = [];
  const wrapped = new Proxy(store, {
    get(target, prop) {
      if (prop === 'commitPiBatch')
        return async (batch: Parameters<AsyncStorage['commitPiBatch']>[0]) => {
          batches.push(batch);
          return target.commitPiBatch(batch);
        };
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  try {
    const rows = Array.from({ length: 5 }, (_, i) =>
      JSON.stringify({
        type: 'message',
        id: String(i),
        parentId: null,
        message: { role: 'user', content: 'x'.repeat(400_000) },
      }),
    );
    await writeFile(join(root, 'a.jsonl'), `${header('s')}${rows.join('\n')}\n`);
    await new PiSync(wrapped, { roots: [root], batchEntries: 64 }).scan();
    assert.equal((await store.getPiSyncState())?.phase, 'idle');
    assert.equal(batches.flatMap((batch) => batch.entries).length, 5);
    assert.ok(batches.every((batch) => batch.offset - batch.expectedOffset <= 1024 * 1024));
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('deduplicates hard links, isolates duplicate session ids and preserves data on missing root', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-sync-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const store = new AsyncStorage(join(dir, 'store.db'));
  try {
    const first = join(root, 'a.jsonl');
    await writeFile(first, header('s') + entry('a'));
    await link(first, join(root, 'alias.jsonl'));
    const sync = new PiSync(store, { roots: [root] });
    await sync.scan();
    const sources = await store.listPiSources();
    assert.equal(sources.length, 1);
    const id = String(sources[0]!.id);
    await writeFile(join(root, 'other.jsonl'), header('s') + entry('other'));
    await sync.scan();
    assert.equal((await store.getPiSyncState())?.phase, 'failed');
    const conflicting = await store.listPiSources();
    assert.equal(conflicting.length, 2);
    const other = conflicting.find((source) => source.id !== id);
    assert.ok(other);
    assert.deepEqual(
      (await store.listPiEntries(String(other.id))).map((value) => value.id),
      ['other'],
    );
    assert.deepEqual(
      (await store.listPiEntries(id)).map((e) => e.id),
      ['a'],
    );
    await rm(root, { recursive: true });
    await sync.scan();
    assert.equal((await store.getPiSyncState())?.phase, 'failed');
    assert.deepEqual(
      (await store.listPiEntries(id)).map((e) => e.id),
      ['a'],
    );
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('cleaned source tombstones do not keep remaining duplicate-session files in conflict', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-cleaned-conflict-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const store = new AsyncStorage(join(dir, 'store.db'));
  const first = join(root, 'a.jsonl');
  const second = join(root, 'b.jsonl');
  try {
    await writeFile(first, header('s') + entry('a'));
    await writeFile(second, header('s') + entry('b'));
    const sync = new PiSync(store, { roots: [root] });
    await sync.scan();
    const sources = await store.listPiSources();
    assert.equal(sources.length, 2);
    const removed = sources.find((source) => source.path === first) ?? sources[0];
    assert.ok(removed);
    await store.deleteHomeSessions([
      { sessionId: 's', sourceId: String(removed.id), key: `source:${removed.id}` },
    ]);
    await sync.scan();
    assert.equal((await store.getPiSyncState())?.phase, 'idle');
    const active = (await store.listPiSources()).filter((source) => source.status !== 'cleaned');
    assert.equal(active.length, 1);
    await store.hidePiSession('s');
    await sync.stop();
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('marks a source missing only after a complete root scan and restores it when found', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-sync-missing-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'a.jsonl');
  const moved = join(dir, 'moved.jsonl');
  const store = new AsyncStorage(join(dir, 'store.db'));
  try {
    await writeFile(file, header('missing') + entry('a'));
    const sync = new PiSync(store, { roots: [root] });
    await sync.scan();
    const source = (await store.listPiSources())[0];
    assert.ok(source);
    await appendFile(file, '{invalid}\n');
    await sync.scan();
    assert.equal((await store.listPiSources())[0]?.status, 'available');
    await writeFile(file, header('missing') + entry('a'));
    await rename(file, moved);
    await sync.scan();
    assert.equal((await store.listPiSources())[0]?.status, 'missing');
    assert.deepEqual(
      (await store.listPiEntries(String(source.id))).map((item) => item.id),
      ['a'],
    );
    await writeFile(file, '{invalid}\n');
    await sync.scan();
    assert.equal(
      (await store.listPiSources()).find((item) => item.id === source.id)?.status,
      'missing',
    );
    await rm(file);
    await rename(moved, file);
    await sync.scan();
    assert.equal(
      (await store.listPiSources()).find((item) => item.id === source.id)?.status,
      'available',
    );
    await rm(root, { recursive: true });
    await sync.scan();
    assert.equal(
      (await store.listPiSources()).find((item) => item.id === source.id)?.status,
      'available',
    );
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('does not mark sources missing when the configured root is replaced across restart', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pi-sync-root-replaced-')));
  const root = join(dir, 'sessions');
  const original = join(dir, 'original');
  await mkdir(root);
  const store = new AsyncStorage(join(dir, 'store.db'));
  try {
    await writeFile(join(root, 'a.jsonl'), header('root-session') + entry('a'));
    await new PiSync(store, { roots: [root] }).scan();
    const source = (await store.listPiSources())[0];
    assert.ok(source);
    await rename(root, original);
    await mkdir(root);
    const replacementRoot = await stat(root, { bigint: true });
    const replacementIdentity = `${replacementRoot.dev}:${replacementRoot.ino}`;
    await writeFile(join(root, 'b.jsonl'), '{invalid}\n');
    await new PiSync(store, { roots: [root] }).scan();
    assert.equal(await store.bindPiRoot(root, replacementIdentity, false), 'changed');
    assert.equal(
      (await store.listPiSources()).find((item) => item.id === source.id)?.status,
      'available',
    );
    await writeFile(join(root, 'b.jsonl'), header('new-root-session') + entry('b'));
    await new PiSync(store, { roots: [root] }).scan();
    const sources = await store.listPiSources();
    assert.equal(sources.find((item) => item.id === source.id)?.status, 'available');
    assert.equal((await store.getPiSyncState())?.phase, 'idle');
    const imported = sources.find((item) => item.sessionId === 'new-root-session');
    assert.ok(imported);
    assert.deepEqual(
      (await store.listPiEntries(String(imported.id))).map((item) => item.id),
      ['b'],
    );
    assert.deepEqual(
      (await store.listPiEntries(String(source.id))).map((item) => item.id),
      ['a'],
    );
    await new PiSync(store, { roots: [root] }).scan();
    assert.equal(
      (await store.listPiSources()).find((item) => item.id === source.id)?.status,
      'missing',
    );
    assert.equal((await store.getPiSyncState())?.phase, 'idle');
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('reused inode with a different session id imports under a separate source', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-sync-inode-reused-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'new.jsonl');
  await writeFile(file, header('new-session') + entry('new-entry'));
  const fileStat = await stat(file, { bigint: true });
  const identity = `${fileStat.dev}:${fileStat.ino}`;
  const id = createHash('sha256').update(identity).digest('hex');
  const store = new AsyncStorage(join(dir, 'store.db'));
  try {
    await store.putPiSource({
      id,
      identity,
      sessionId: 'old-session',
      path: file,
      root,
      status: 'missing',
    });
    await new PiSync(store, { roots: [root] }).scan();
    const sources = await store.listPiSources();
    const imported = sources.find((source) => source.sessionId === 'new-session');
    assert.ok(imported);
    assert.notEqual(imported.id, id);
    assert.deepEqual(
      (await store.listPiEntries(String(imported.id))).map((item) => item.id),
      ['new-entry'],
    );
    assert.equal((await store.getPiSyncState())?.phase, 'idle');
    await new PiSync(store, { roots: [root] }).scan();
    assert.equal(
      (await store.listPiSources()).filter((source) => source.sessionId === 'new-session').length,
      1,
    );
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('cleaned identity does not block a reused inode from another session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-sync-cleaned-inode-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'new.jsonl');
  await writeFile(file, header('new-session') + entry('new-entry'));
  const fileStat = await stat(file, { bigint: true });
  const identity = `${fileStat.dev}:${fileStat.ino}`;
  const id = createHash('sha256').update(identity).digest('hex');
  const store = new AsyncStorage(join(dir, 'store.db'));
  try {
    await store.putPiSource({
      id,
      identity,
      sessionId: 'old-session',
      path: join(root, 'old.jsonl'),
      root,
      status: 'cleaned',
    });
    await new PiSync(store, { roots: [root] }).scan();
    const sources = await store.listPiSources();
    const imported = sources.find((source) => source.sessionId === 'new-session');
    assert.ok(imported);
    assert.notEqual(imported.id, id);
    assert.equal(imported.status, 'available');
    assert.deepEqual(
      (await store.listPiEntries(String(imported.id))).map((item) => item.id),
      ['new-entry'],
    );
    assert.equal((await store.getPiSyncState())?.phase, 'idle');
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('cleaned identity still fences its own session unless allowCleanedSession targets it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-sync-cleaned-own-session-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'late.jsonl');
  await writeFile(file, header('old-session') + entry('late-entry'));
  const fileStat = await stat(file, { bigint: true });
  const identity = `${fileStat.dev}:${fileStat.ino}`;
  const id = createHash('sha256').update(identity).digest('hex');
  const store = new AsyncStorage(join(dir, 'store.db'));
  try {
    await store.putPiSource({
      id,
      identity,
      sessionId: 'old-session',
      path: file,
      root,
      status: 'cleaned',
    });
    const sync = new PiSync(store, { roots: [root] });
    await sync.scan();
    let source = (await store.listPiSources()).find((item) => item.id === id);
    assert.equal(source?.status, 'cleaned');
    assert.deepEqual(await store.listPiEntries(id), []);
    assert.equal((await store.getPiSyncState())?.phase, 'idle');
    await sync.scan('all', { root, path: file, allowCleanedSession: true });
    source = (await store.listPiSources()).find(
      (item) => item.sessionId === 'old-session' && item.status === 'available',
    );
    assert.ok(source);
    assert.notEqual(source.id, id);
    assert.deepEqual(
      (await store.listPiEntries(String(source.id))).map((item) => item.id),
      ['late-entry'],
    );
    await sync.scan();
    const active = (await store.listPiSources()).filter(
      (item) => item.sessionId === 'old-session' && item.status === 'available',
    );
    assert.equal(active.length, 1);
    assert.deepEqual(
      (await store.listPiEntries(String(active[0]?.id))).map((item) => item.id),
      ['late-entry'],
    );
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('targeted allowCleanedSession scan matches files when configured root resolves to a different realpath', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-sync-cleaned-alias-root-'));
  const realRoot = join(dir, 'real-sessions');
  const aliasRoot = join(dir, 'alias-sessions');
  await mkdir(realRoot);
  try {
    await symlink(realRoot, aliasRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      await rm(dir, { recursive: true, force: true });
      t.skip('symbolic links require privileges unavailable on this host');
      return;
    }
    throw error;
  }
  const aliasFile = join(aliasRoot, 'late.jsonl');
  await writeFile(aliasFile, header('old-session') + entry('late-entry'));
  const fileStat = await stat(aliasFile, { bigint: true });
  const identity = `${fileStat.dev}:${fileStat.ino}`;
  const id = createHash('sha256').update(identity).digest('hex');
  const store = new AsyncStorage(join(dir, 'store.db'));
  try {
    await store.putPiSource({
      id,
      identity,
      sessionId: 'old-session',
      path: aliasFile,
      root: aliasRoot,
      status: 'cleaned',
    });
    const sync = new PiSync(store, { roots: [aliasRoot] });
    await sync.scan();
    assert.equal((await store.listPiSources()).find((item) => item.id === id)?.status, 'cleaned');

    await sync.scan('all', { root: aliasRoot, path: aliasFile, allowCleanedSession: true });
    const source = (await store.listPiSources()).find(
      (item) => item.sessionId === 'old-session' && item.status === 'available',
    );
    assert.ok(source, 'targeted allowCleanedSession scan must match via canonical realpath');
    assert.notEqual(source.id, id);
    assert.deepEqual(
      (await store.listPiEntries(String(source.id))).map((item) => item.id),
      ['late-entry'],
    );
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('does not scan symlinked files or directories outside the configured root', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-sync-'));
  const root = join(dir, 'sessions');
  const outside = join(dir, 'outside');
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(outside, 'secret.jsonl'), header('outside') + entry('secret'));
  try {
    await symlink(join(outside, 'secret.jsonl'), join(root, 'link.jsonl'));
    await symlink(outside, join(root, 'link-dir'));
  } catch (error) {
    // Windows needs Developer Mode or SeCreateSymbolicLinkPrivilege to create links.
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      await rm(dir, { recursive: true, force: true });
      t.skip('symbolic links require privileges unavailable on this host');
      return;
    }
    throw error;
  }
  const store = new AsyncStorage(join(dir, 'store.db'));
  try {
    await new PiSync(store, { roots: [root] }).scan();
    assert.equal((await store.listPiSources()).length, 0);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('file mutation during a committed batch preserves the active generation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-sync-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'a.jsonl');
  const store = new AsyncStorage(join(dir, 'store.db'));
  try {
    await writeFile(file, header('s') + entry('a'));
    await new PiSync(store, { roots: [root] }).scan();
    const id = String((await store.listPiSources())[0]!.id);
    await writeFile(file, header('s') + entry('b'));
    let mutated = false;
    const wrapped = new Proxy(store, {
      get(target, prop) {
        if (prop === 'commitPiBatch')
          return async (...args: Parameters<AsyncStorage['commitPiBatch']>) => {
            await target.commitPiBatch(...args);
            if (!mutated) {
              mutated = true;
              await writeFile(file, header('s') + entry('c'));
            }
          };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await new PiSync(wrapped, { roots: [root] }).scan();
    assert.equal((await store.getPiSyncState())?.phase, 'failed');
    assert.deepEqual(
      (await store.listPiEntries(id)).map((e) => e.id),
      ['a'],
    );
    await new PiSync(store, { roots: [root] }).scan();
    assert.deepEqual(
      (await store.listPiEntries(id)).map((e) => e.id),
      ['c'],
    );
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('stop cancels discovery before another file is read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-sync-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  await writeFile(join(root, 'a.jsonl'), header('a') + entry('a'));
  const store = new AsyncStorage(join(dir, 'store.db'));
  let release!: () => void;
  let started!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const wrapped = new Proxy(store, {
    get(target, prop) {
      if (prop === 'setPiSyncState')
        return async (...args: Parameters<AsyncStorage['setPiSyncState']>) => {
          if (args[0].phase === 'scanning') {
            started();
            await blocked;
          }
          return target.setPiSyncState(...args);
        };
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  try {
    const sync = new PiSync(wrapped, { roots: [root] });
    const scanning = sync.scan();
    await ready;
    const stopping = sync.stop(25);
    sync.scan();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await assert.rejects(
        Promise.race([
          stopping,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('stop did not enforce deadline')), 250);
          }),
        ]),
        /Pi sync stop timed out/,
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
    release();
    await scanning;
    assert.equal((await store.getPiSyncState())?.phase, 'stopped');
    assert.equal((await store.listPiSources()).length, 0);
  } finally {
    release();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('stopping after a committed batch keeps its durable progress', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-sync-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  await writeFile(join(root, 'a.jsonl'), header('s') + entry('a') + entry('b'));
  const store = new AsyncStorage(join(dir, 'store.db'));
  let release!: () => void;
  let started!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  let committed: Parameters<AsyncStorage['commitPiBatch']>[0] | undefined;
  const wrapped = new Proxy(store, {
    get(target, prop) {
      if (prop === 'commitPiBatch')
        return async (batch: Parameters<AsyncStorage['commitPiBatch']>[0]) => {
          await target.commitPiBatch(batch);
          committed = batch;
          started();
          await blocked;
        };
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  try {
    const sync = new PiSync(wrapped, { roots: [root], batchEntries: 1 });
    const scanning = sync.scan();
    await ready;
    const stopping = sync.stop();
    release();
    await Promise.all([scanning, stopping]);
    assert.ok(committed);
    assert.equal(
      await store.getPiProgress(committed.sourceId, committed.generation),
      committed.offset,
    );
    await new PiSync(store, { roots: [root], batchEntries: 1 }).scan();
    const generations = await store.listPiGenerations(committed.sourceId);
    assert.equal(
      generations.find((generation) => generation.active)?.generation,
      committed.generation,
    );
    assert.deepEqual(
      (await store.listPiEntries(committed.sourceId)).map((value) => value.id),
      ['a', 'b'],
    );
  } finally {
    release();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the sync root containment check rejects Windows parent escapes', () => {
  const api = { relative: win32.relative, isAbsolute: win32.isAbsolute };
  // path.win32.relative yields '..\\name', which a '../' prefix test would let through.
  assert.equal(isInsideSyncRoot('C:\\root', 'C:\\root\\..\\evil.jsonl', api), false);
  assert.equal(isInsideSyncRoot('C:\\root', 'C:\\root2\\a.jsonl', api), false);
  assert.equal(isInsideSyncRoot('C:\\root', 'D:\\evil.jsonl', api), false);
  assert.equal(isInsideSyncRoot('C:\\root', 'C:\\root', api), false);
  assert.equal(isInsideSyncRoot('C:\\root', 'C:\\root\\a.jsonl', api), true);
  assert.equal(isInsideSyncRoot('C:\\root', 'C:\\root\\nested\\a.jsonl', api), true);
});

test('the sync root containment check rejects POSIX parent escapes', () => {
  assert.equal(isInsideSyncRoot('/tmp/root', '/tmp/root/../evil.jsonl'), false);
  assert.equal(isInsideSyncRoot('/tmp/root', '/tmp/root2/a.jsonl'), false);
  assert.equal(isInsideSyncRoot('/tmp/root', '/tmp/root'), false);
  assert.equal(isInsideSyncRoot('/tmp/root', '/tmp/root/a.jsonl'), true);
});

test('a restart with an unchanged file does not re-import the whole session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-restart-noop-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'a.jsonl');
  await writeFile(file, header('s') + entry('a') + entry('b', 'a'));
  const store = new AsyncStorage(join(dir, 'store.db'));
  try {
    await new PiSync(store, { roots: [root] }).scan();
    const id = String((await store.listPiSources())[0]!.id);
    const before = await store.listPiGenerations(id);
    assert.equal(before.length, 1);
    const importCount = await new Promise<number>((resolve, reject) => {
      let reads = 0;
      const wrapped = new Proxy(store, {
        get(target, prop) {
          if (prop === 'commitPiBatch')
            return async (batch: Parameters<AsyncStorage['commitPiBatch']>[0]) => {
              reads++;
              return target.commitPiBatch(batch);
            };
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      new PiSync(wrapped, { roots: [root] })
        .scan()
        .then(() => resolve(reads))
        .catch(reject);
    });
    assert.equal(importCount, 0, 'an unchanged file must not be imported again');
    const after = await store.listPiGenerations(id);
    assert.equal(after.length, 1, 'no new generation may be created');
    assert.deepEqual(
      (await store.listPiEntries(id)).map((value) => value.id),
      ['a', 'b'],
    );
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an append stages only new entries and merges them into the active generation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-append-merge-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'session.jsonl');
  const store = new AsyncStorage(join(dir, 'store.db'));
  const sync = new PiSync(store, { roots: [root], batchEntries: 2 });
  try {
    const initial = header('s') + Array.from({ length: 40 }, (_, i) => entry(`old-${i}`)).join('');
    await writeFile(file, initial);
    await sync.scan();
    const id = String((await store.listPiSourceRefs())[0]!.id);
    const before = (await store.listPiGenerations(id)).find((item) => item.active);
    assert(before);
    let copies = 0;
    const copy = store.copyPiGenerationBatch.bind(store);
    store.copyPiGenerationBatch = async (...args) => {
      copies++;
      return copy(...args);
    };
    const merge = store.mergePiGeneration.bind(store);
    store.mergePiGeneration = async (...args) => {
      // The active generation must still hold every previously stored row at merge time.
      const visible = await store.listPiEntries(id);
      assert.equal(visible.length, 40);
      assert.equal(visible[0]?.id, 'old-0');
      assert.equal(visible.at(-1)?.id, 'old-39');
      return merge(...args);
    };
    const staged: string[] = [];
    const commit = store.commitPiBatch.bind(store);
    store.commitPiBatch = async (batch) => {
      staged.push(...batch.entries.map((item) => item.id));
      return commit(batch);
    };
    const appended = entry('new-0', 'old-39') + entry('new-1', 'new-0');
    await appendFile(file, appended);
    await sync.scan();
    assert.equal(copies, 0, 'an append must not copy the existing prefix');
    assert.deepEqual(staged, ['new-0', 'new-1']);
    assert.equal((await store.getPiSyncState())?.phase, 'idle');
    const after = (await store.listPiGenerations(id)).find((item) => item.active);
    assert(after);
    assert.equal(after.generation, before.generation, 'the active generation is reused');
    assert.equal(after.offset, before.offset + Buffer.byteLength(appended));
    assert.equal(after.checkpoint?.line, (before.checkpoint?.line ?? 0) + 2);
    const ids = (await store.listPiEntries(id)).map((item) => item.id);
    assert.equal(ids.length, 42);
    assert.deepEqual(ids.slice(-2), ['new-0', 'new-1']);
    assert.equal((await store.listPiGenerations(id)).length, 1, 'the staging generation is gone');
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failed append leaves the active generation exactly as it was', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-append-failed-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'session.jsonl');
  const store = new AsyncStorage(join(dir, 'store.db'));
  const sync = new PiSync(store, { roots: [root], batchEntries: 1 });
  try {
    await writeFile(file, header('s') + entry('a') + entry('b', 'a'));
    await sync.scan();
    const id = String((await store.listPiSourceRefs())[0]!.id);
    const before = (await store.listPiGenerations(id)).find((item) => item.active);
    assert(before);
    const commit = store.commitPiBatch.bind(store);
    let batches = 0;
    store.commitPiBatch = async (batch) => {
      if (batch.entries.length && ++batches === 2) throw new Error('storage failure');
      return commit(batch);
    };
    await appendFile(file, entry('c', 'b') + entry('d', 'c'));
    await sync.scan();
    assert.equal((await store.getPiSyncState())?.phase, 'failed');
    assert.deepEqual(
      (await store.listPiEntries(id)).map((item) => item.id),
      ['a', 'b'],
    );
    const unchanged = (await store.listPiGenerations(id)).find((item) => item.active);
    assert.equal(unchanged?.generation, before.generation);
    assert.equal(unchanged?.offset, before.offset);
    assert.deepEqual(unchanged?.checkpoint, before.checkpoint);
    assert.equal(
      (await store.listPiGenerations(id)).some((item) => item.checkpoint?.staged),
      false,
      'the staging generation is gone',
    );
    store.commitPiBatch = commit;
    await sync.scan();
    assert.deepEqual(
      (await store.listPiEntries(id)).map((item) => item.id),
      ['a', 'b', 'c', 'd'],
    );
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a rejected duplicate suffix keeps the active history and recovers on rewrite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-append-duplicate-'));
  const root = join(dir, 'sessions');
  await mkdir(root);
  const file = join(root, 'session.jsonl');
  const store = new AsyncStorage(join(dir, 'store.db'));
  const sync = new PiSync(store, { roots: [root] });
  try {
    await writeFile(file, header('s') + entry('a') + entry('b', 'a'));
    await sync.scan();
    const id = String((await store.listPiSourceRefs())[0]!.id);
    const before = (await store.listPiGenerations(id)).find((item) => item.active);
    assert(before);
    await appendFile(file, entry('a'));
    await sync.scan();
    assert.equal((await store.getPiSyncState())?.phase, 'failed');
    assert.deepEqual(
      (await store.listPiEntries(id)).map((item) => item.id),
      ['a', 'b'],
    );
    const unchanged = (await store.listPiGenerations(id)).find((item) => item.active);
    assert.equal(unchanged?.offset, before.offset);
    assert.deepEqual(unchanged?.checkpoint, before.checkpoint);
    assert.equal(
      (await store.listPiGenerations(id)).some((item) => item.checkpoint?.staged),
      false,
    );
  } finally {
    await sync.stop();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
