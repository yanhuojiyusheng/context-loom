import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readdirSync } from 'node:fs';
import fsPromises, {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  archiveAndRemovePiFile,
  PreservedPiArchiveError,
  piTrashDir,
  removeArchivedPiFile,
  restoreArchivedPiFile,
} from '../src/pi-trash.ts';
import { createLoomServer } from '../src/server.ts';
import { Storage } from '../src/storage.ts';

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

test('pi-trash cancels removal when the session file grows during archiving', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-pi-trash-race-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  const file = join(root, 'sess-race.jsonl');
  await mkdir(root, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const base = `${Array.from({ length: 50_000 }, (_, index) =>
    JSON.stringify({ index, text: `line-${index}-${(index * 2654435761) % 1000003}` }),
  ).join('\n')}\n`;
  const appended = `${JSON.stringify({ appended: true })}\n`;
  await writeFile(file, base, 'utf8');
  let appendedDuringArchive = false;
  const timer = setInterval(() => {
    if (appendedDuringArchive) return;
    if (
      existsSync(piTrashDir(dataDir)) &&
      readdirSync(piTrashDir(dataDir)).some((name) => name.endsWith('.tmp'))
    ) {
      appendedDuringArchive = true;
      appendFileSync(file, appended);
    }
  }, 1);
  try {
    await assert.rejects(
      () => archiveAndRemovePiFile({ dataDir, roots: [root], resolvedRoot: root, filePath: file }),
      /changed during archiving/,
    );
  } finally {
    clearInterval(timer);
  }
  try {
    assert.equal(appendedDuringArchive, true);
    assert.equal(await readFile(file, 'utf8'), base + appended);
    assert.deepEqual(await readdir(piTrashDir(dataDir)).catch(() => []), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pi-trash archives, restores byte-for-byte, refuses overwrite/escape/symlinks/tamper', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-pi-trash-unit-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  const sub = join(root, 'workspace-a');
  const file = join(sub, 'sess-1.jsonl');
  const content = piSessionJsonl('sess-1', '/repo/a', 'hello', 'world');
  await mkdir(sub, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(file, content, 'utf8');

  try {
    // Reject non-.jsonl
    const txt = join(sub, 'note.txt');
    await writeFile(txt, 'hi', 'utf8');
    await assert.rejects(
      () => archiveAndRemovePiFile({ dataDir, roots: [root], resolvedRoot: root, filePath: txt }),
      /\.jsonl/,
    );

    // Reject path outside root
    const outside = join(dir, 'outside.jsonl');
    await writeFile(outside, content, 'utf8');
    await assert.rejects(
      () =>
        archiveAndRemovePiFile({ dataDir, roots: [root], resolvedRoot: root, filePath: outside }),
      /outside/,
    );

    // Reject symlink (on platforms supporting symlinks)
    const linkPath = join(sub, 'link.jsonl');
    let linkCreated = false;
    try {
      await symlink(file, linkPath);
      linkCreated = true;
    } catch {
      // Windows without symlink privilege
    }
    if (linkCreated) {
      await assert.rejects(
        () =>
          archiveAndRemovePiFile({
            dataDir,
            roots: [root],
            resolvedRoot: root,
            filePath: linkPath,
          }),
        /regular file/,
      );
      await rm(linkPath, { force: true });
    }

    // Archive and remove original
    const meta = await archiveAndRemovePiFile({
      dataDir,
      roots: [root],
      resolvedRoot: root,
      filePath: file,
    });
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(join(piTrashDir(dataDir), meta.archiveName)), true);
    assert.equal(meta.originalBytes, Buffer.byteLength(content, 'utf8'));

    // Refuse overwrite if a new file exists at original path
    await writeFile(file, 'conflict-content', 'utf8');
    await assert.rejects(
      () =>
        restoreArchivedPiFile({
          dataDir,
          roots: [root],
          resolvedRoot: root,
          filePath: file,
          archive: meta,
        }),
      /refusing to overwrite/,
    );
    await rm(file);

    // Refuse restore on tampered SHA-256
    await assert.rejects(
      () =>
        restoreArchivedPiFile({
          dataDir,
          roots: [root],
          resolvedRoot: root,
          filePath: file,
          archive: { ...meta, sha256: '0'.repeat(64) },
        }),
      /verification failed/,
    );
    assert.equal(existsSync(file), false);

    // Remove parent directory to confirm restore recreates it and restores byte-for-byte
    await rm(dirname(file), { recursive: true, force: true });
    const restored = await restoreArchivedPiFile({
      dataDir,
      roots: [root],
      resolvedRoot: root,
      filePath: file,
      archive: meta,
    });
    assert.equal(restored.configuredRoot, root);
    assert.equal(await readFile(file, 'utf8'), content);

    await removeArchivedPiFile(dataDir, meta.archiveName);
    assert.equal(existsSync(join(piTrashDir(dataDir), meta.archiveName)), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('home delete archives Pi files into Loom trash, blocks running Pi sessions, restores in place, and purges archive', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-pi-trash-e2e-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  const sub = join(root, 'repo');
  await mkdir(sub, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const fileA = join(sub, 'sess-a.jsonl');
  const fileB = join(sub, 'sess-b.jsonl');
  const contentA = piSessionJsonl('sess-a', '/repo', 'first task', 'done A');
  const contentB = piSessionJsonl('sess-b', '/repo', 'active task', 'done B');
  await writeFile(fileA, contentA, 'utf8');
  await writeFile(fileB, contentB, 'utf8');

  const server = createLoomServer({ dataDir, piRoots: [root] });
  try {
    await server.ready();
    const base = await listen(server);

    // Sync Pi sessions and wait until both sessions appear in Home summary
    const syncRes = await fetch(`${base}/api/pi/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'all' }),
    });
    assert.ok(syncRes.status === 200 || syncRes.status === 202);
    type SummaryRow = {
      key: string;
      sessionId: string;
      sourceId: string | null;
      piFileArchived?: { archiveName: string };
    };
    let rowA: SummaryRow | undefined;
    let rowB: SummaryRow | undefined;
    for (let i = 0; i < 300; i++) {
      const listRes = await fetch(`${base}/api/home/sessions?page=0&limit=20&format=summary`);
      const listData = (await listRes.json()) as { rows: SummaryRow[] };
      rowA = listData.rows.find((r) => r.sessionId === 'sess-a');
      rowB = listData.rows.find((r) => r.sessionId === 'sess-b');
      if (rowA?.sourceId && rowB?.sourceId) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(rowA?.sourceId && rowB?.sourceId);

    // 1) Mark sess-b as actively running in a live Pi process via heartbeat poll
    const pollRes = await fetch(`${base}/api/pi/current/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        instanceId: 'pi-live-1',
        sessionId: 'sess-b',
        revision: 1,
        branchId: null,
        supported: true,
      }),
    });
    assert.equal(pollRes.status, 200);

    // Attempting to archive-delete running sess-b must be blocked with 409
    const blockedRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ key: rowB.key, sessionId: 'sess-b', sourceId: rowB.sourceId }],
        archivePiFiles: true,
      }),
    });
    assert.equal(blockedRes.status, 409);
    const blockedBody = (await blockedRes.json()) as {
      error: string;
      activeBlocked: string[];
    };
    assert.deepEqual(blockedBody.activeBlocked, ['sess-b']);
    assert.match(blockedBody.error, /running/);
    assert.equal(existsSync(fileB), true);

    // 2) Archive-delete idle sess-a -> removes fileA from Pi dir and stores archive in pi-trash
    const delRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ key: rowA.key, sessionId: 'sess-a', sourceId: rowA.sourceId }],
        archivePiFiles: true,
      }),
    });
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as {
      ok: boolean;
      archivedPiCount: number;
      piFileErrors: unknown[];
    };
    assert.equal(delBody.archivedPiCount, 1);
    assert.equal(delBody.piFileErrors.length, 0);
    assert.equal(existsSync(fileA), false);

    // Trash list exposes piFileArchived metadata
    const trashRes = await fetch(
      `${base}/api/home/sessions?page=0&limit=20&format=summary&view=trash`,
    );
    const trashData = (await trashRes.json()) as {
      rows: Array<{
        key: string;
        sessionId: string;
        sourceId: string | null;
        piFileArchived?: { archiveName: string; sha256: string };
      }>;
    };
    const trashedA = trashData.rows.find((r) => r.sessionId === 'sess-a');
    assert.ok(trashedA?.piFileArchived?.archiveName);
    assert.equal(existsSync(join(piTrashDir(dataDir), trashedA.piFileArchived.archiveName)), true);

    // 3) Restore sess-a from Trash -> restores fileA byte-for-byte and removes archive
    const restoreRes = await fetch(`${base}/api/home/sessions/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        key: trashedA.key,
        sessionId: 'sess-a',
        sourceId: trashedA.sourceId,
      }),
    });
    assert.equal(restoreRes.status, 200);
    const restoreBody = (await restoreRes.json()) as { ok: boolean; piFileRestored?: boolean };
    assert.equal(restoreBody.piFileRestored, true);
    assert.equal(existsSync(fileA), true);
    assert.equal(await readFile(fileA, 'utf8'), contentA);
    assert.equal(existsSync(join(piTrashDir(dataDir), trashedA.piFileArchived.archiveName)), false);

    // 4) Archive-delete sess-a again, then permanently purge Trash -> archive file is deleted
    const listAfterRes = await fetch(`${base}/api/home/sessions?page=0&limit=20&format=summary`);
    const listAfter = (await listAfterRes.json()) as {
      rows: Array<{ key: string; sessionId: string; sourceId: string | null }>;
    };
    const restoredRowA = listAfter.rows.find((r) => r.sessionId === 'sess-a');
    assert.ok(restoredRowA?.sourceId);

    const delAgainRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ key: restoredRowA.key, sessionId: 'sess-a', sourceId: restoredRowA.sourceId }],
        archivePiFiles: true,
      }),
    });
    assert.equal(delAgainRes.status, 200);
    assert.equal(existsSync(fileA), false);
    const trashFilesBeforePurge = await readdir(piTrashDir(dataDir));
    assert.equal(trashFilesBeforePurge.length, 1);

    const purgeRes = await fetch(`${base}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ key: restoredRowA.key, sessionId: 'sess-a', sourceId: restoredRowA.sourceId }],
      }),
    });
    assert.equal(purgeRes.status, 200);
    const trashFilesAfterPurge = await readdir(piTrashDir(dataDir));
    assert.equal(trashFilesAfterPurge.length, 0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('home archive delete preserves a recoverable trash reference when rollback fails after a new file appears', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-pi-trash-rollback-race-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  await mkdir(root, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const file = join(root, 'sess-rollback.jsonl');
  const originalContent = `${piSessionJsonl('sess-rollback', '/repo', 'rollback prompt', 'rollback reply')}\n`;
  const newContent = 'new-session-content\n';
  await writeFile(file, originalContent, 'utf8');

  const server = createLoomServer({ dataDir, piRoots: [root] });
  try {
    await server.ready();
    const base = await listen(server);
    const syncRes = await fetch(`${base}/api/pi/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'all' }),
    });
    assert.ok(syncRes.status === 200 || syncRes.status === 202);
    type SummaryRow = {
      key: string;
      sessionId: string;
      sourceId: string | null;
      conflict?: boolean;
      piFileArchived?: { archiveName: string; sha256: string };
    };
    let row: SummaryRow | undefined;
    for (let i = 0; i < 300; i++) {
      const listRes = await fetch(`${base}/api/home/sessions?page=0&limit=20&format=summary`);
      const listData = (await listRes.json()) as { rows: SummaryRow[] };
      row = listData.rows.find((item) => item.sessionId === 'sess-rollback');
      if (row?.sourceId) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(row?.sourceId);

    let triggered = false;
    const originalUnlink = fsPromises.unlink.bind(fsPromises);
    const unlinkMock = t.mock.method(fsPromises, 'unlink', async (path: unknown) => {
      await originalUnlink(path as Parameters<typeof fsPromises.unlink>[0]);
      if (!triggered && path === file) {
        triggered = true;
        await writeFile(file, newContent, 'utf8');
        const pollRes = await fetch(`${base}/api/pi/current/poll`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            instanceId: 'pi-rollback-race',
            sessionId: 'sess-rollback',
            revision: 1,
            branchId: null,
            supported: true,
          }),
        });
        assert.equal(pollRes.status, 200);
      }
    });
    syncBuiltinESMExports();
    let deleteRes: Response;
    try {
      deleteRes = await fetch(`${base}/api/home/sessions/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessions: [{ key: row.key, sessionId: 'sess-rollback', sourceId: row.sourceId }],
          archivePiFiles: true,
        }),
      });
    } finally {
      unlinkMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(triggered, true);
    assert.equal(deleteRes.status, 409);
    const deleteBody = (await deleteRes.json()) as {
      error: string;
      activeBlocked: string[];
      piFileErrors: Array<{ sessionId: string; error: string }>;
      archivedPiCount: number;
    };
    assert.ok(deleteBody.activeBlocked.includes('sess-rollback'));
    assert.equal(deleteBody.archivedPiCount, 0);
    assert.equal(deleteBody.piFileErrors.length, 1);
    assert.equal(deleteBody.piFileErrors[0]?.sessionId, 'sess-rollback');
    assert.match(deleteBody.piFileErrors[0]?.error ?? '', /refusing to overwrite/);
    assert.equal(deleteBody.error, deleteBody.piFileErrors[0]?.error);
    assert.equal(await readFile(file, 'utf8'), newContent);

    const trashRes = await fetch(
      `${base}/api/home/sessions?page=0&limit=20&format=summary&view=trash`,
    );
    const trashData = (await trashRes.json()) as { rows: SummaryRow[] };
    const preserved = trashData.rows.find(
      (item) => item.sessionId === 'sess-rollback' && item.key.startsWith('archive:'),
    );
    assert.ok(preserved?.piFileArchived?.archiveName);
    const archivePath = join(piTrashDir(dataDir), preserved.piFileArchived.archiveName);
    assert.equal(existsSync(archivePath), true);

    const conflictRestore = await fetch(`${base}/api/home/sessions/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        key: preserved.key,
        sessionId: preserved.sessionId,
        sourceId: preserved.sourceId,
      }),
    });
    assert.equal(conflictRestore.status, 409);
    assert.equal(await readFile(file, 'utf8'), newContent);
    assert.equal(existsSync(archivePath), true);

    await rm(file, { force: true });
    const restoreRes = await fetch(`${base}/api/home/sessions/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        key: preserved.key,
        sessionId: preserved.sessionId,
        sourceId: preserved.sourceId,
      }),
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(await readFile(file, 'utf8'), originalContent);
    assert.equal(existsSync(archivePath), false);

    const restoredListRes = await fetch(`${base}/api/home/sessions?page=0&limit=20&format=summary`);
    const restoredList = (await restoredListRes.json()) as { rows: SummaryRow[] };
    const restoredRows = restoredList.rows.filter((item) => item.sessionId === 'sess-rollback');
    assert.equal(restoredRows.length, 1);
    assert.equal(restoredRows[0]?.conflict, false);
    assert.ok(restoredRows[0]?.sourceId);

    const restoredSync = (await (await fetch(`${base}/api/pi/sync`)).json()) as {
      phase: string;
      failed: number;
      failures?: Array<{ error?: string }>;
    };
    assert.notEqual(restoredSync.phase, 'failed');
    assert.equal(restoredSync.failed, 0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/home/sessions/restore supports batch sessions and allMatching with partial conflict handling', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-batch-restore-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  const projectDir = join(root, 'repo-batch');
  await mkdir(projectDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const fileA = join(projectDir, 'batch-a.jsonl');
  const fileB = join(projectDir, 'batch-b.jsonl');
  const contentA = `${piSessionJsonl('batch-a', '/repo/batch', 'Batch A prompt', 'Batch A reply')}\n`;
  const contentB = `${piSessionJsonl('batch-b', '/repo/batch', 'Batch B prompt', 'Batch B reply')}\n`;
  await writeFile(fileA, contentA, 'utf8');
  await writeFile(fileB, contentB, 'utf8');

  // Seed one Loom-only session
  const seed = new Storage(join(dataDir, 'loom.sqlite'));
  seed.create({
    id: 'req-loom-batch',
    sessionId: 'batch-loom',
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
  seed.complete('req-loom-batch', { status: 'complete', response: { ok: true } });
  seed.close();

  const server = createLoomServer({ dataDir, piRoots: [root] });
  try {
    await server.ready();
    const base = await listen(server);

    const syncRes = await fetch(`${base}/api/pi/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'all' }),
    });
    assert.ok(syncRes.status === 200 || syncRes.status === 202);

    let activeRows: Array<{ key: string; sessionId: string; sourceId: string | null }> = [];
    for (let i = 0; i < 300; i++) {
      const res = await fetch(`${base}/api/home/sessions?page=0&limit=20&format=summary`);
      const body = (await res.json()) as {
        total: number;
        stale?: boolean;
        rows: typeof activeRows;
      };
      if (body.total >= 3 && !body.stale) {
        activeRows = body.rows;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(activeRows.length, 3);

    // Move all 3 sessions to Trash, archiving Pi files
    const delRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: activeRows.map((r) => ({
          key: r.key,
          sessionId: r.sessionId,
          sourceId: r.sourceId,
        })),
        archivePiFiles: true,
      }),
    });
    assert.equal(delRes.status, 200);
    assert.equal(existsSync(fileA), false);
    assert.equal(existsSync(fileB), false);

    // Put a blocking file at fileB to verify overwrite protection & partial restore
    await writeFile(fileB, 'blocker-content', 'utf8');

    const trashRes = await fetch(
      `${base}/api/home/sessions?page=0&limit=20&view=trash&format=summary`,
    );
    const trashBody = (await trashRes.json()) as {
      total: number;
      rows: Array<{ key: string; sessionId: string; sourceId: string | null }>;
    };
    assert.equal(trashBody.total, 3);

    const batchRes = await fetch(`${base}/api/home/sessions/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: trashBody.rows.map((r) => ({
          key: r.key,
          sessionId: r.sessionId,
          sourceId: r.sourceId,
        })),
      }),
    });
    assert.equal(batchRes.status, 200);
    const batchBody = (await batchRes.json()) as {
      ok: boolean;
      restored: Array<{ sessionId: string; kind: string; piFileRestored?: boolean }>;
      failed: Array<{ sessionId: string; error: string }>;
      restoredFromArchiveCount: number;
    };
    assert.equal(batchBody.ok, true);
    assert.equal(batchBody.restoredFromArchiveCount, 1);
    assert.deepEqual(batchBody.restored.map((r) => r.sessionId).sort(), ['batch-a', 'batch-loom']);
    assert.deepEqual(
      batchBody.failed.map((f) => f.sessionId),
      ['batch-b'],
    );
    assert.equal(await readFile(fileA, 'utf8'), contentA);
    assert.equal(await readFile(fileB, 'utf8'), 'blocker-content');

    // Remove the blocking file, then restore remaining Trash using allMatching: true
    await rm(fileB);
    const allRestoreRes = await fetch(`${base}/api/home/sessions/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allMatching: true }),
    });
    assert.equal(allRestoreRes.status, 200);
    const allRestoreBody = (await allRestoreRes.json()) as {
      restored: Array<{ sessionId: string }>;
      failed: unknown[];
      restoredFromArchiveCount: number;
    };
    assert.deepEqual(
      allRestoreBody.restored.map((r) => r.sessionId),
      ['batch-b'],
    );
    assert.equal(allRestoreBody.failed.length, 0);
    assert.equal(allRestoreBody.restoredFromArchiveCount, 1);
    assert.equal(await readFile(fileB, 'utf8'), contentB);

    const finalTrashRes = await fetch(
      `${base}/api/home/sessions?page=0&limit=20&view=trash&format=summary`,
    );
    const finalTrashBody = (await finalTrashRes.json()) as { total: number };
    assert.equal(finalTrashBody.total, 0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('archiveAndRemovePiFile throws PreservedPiArchiveError when post-unlink recovery cannot link', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-pi-trash-unrecoverable-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  await mkdir(root, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const file = join(root, 'sess-unrec.jsonl');
  await writeFile(file, 'initial-line\n', 'utf8');

  const origUnlink = fsPromises.unlink;
  const origLink = fsPromises.link;
  t.after(() => {
    fsPromises.unlink = origUnlink;
    fsPromises.link = origLink;
    syncBuiltinESMExports();
  });

  // Append right before unlink so postStat sees a concurrent write after archiving
  fsPromises.unlink = async (path) => {
    if (String(path) === file) appendFileSync(file, 'concurrent-write\n', 'utf8');
    return origUnlink(path);
  };
  fsPromises.link = async () => {
    throw Object.assign(new Error('simulated I/O error'), { code: 'EIO' });
  };
  syncBuiltinESMExports();

  try {
    let caught: unknown;
    try {
      await archiveAndRemovePiFile({
        dataDir,
        roots: [root],
        resolvedRoot: root,
        filePath: file,
      });
    } catch (error) {
      caught = error;
    }
    assert(caught instanceof PreservedPiArchiveError);
    assert.match(caught.message, new RegExp(caught.archive.archiveName.replaceAll('.', '\\.')));
    assert.equal(existsSync(join(piTrashDir(dataDir), caught.archive.archiveName)), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
