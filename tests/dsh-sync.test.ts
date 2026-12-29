import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { constants, zstdCompressSync } from 'node:zlib';
import { AsyncStorage } from '../src/async-storage.ts';
import { DshSync } from '../src/dsh-sync.ts';
import { dshTrashDir } from '../src/dsh-trash.ts';
import { createLoomServer } from '../src/server.ts';

const execFileAsync = promisify(execFile);

function zstdFrame(text: string): Buffer {
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  });
}

async function writeDshZstdSession(
  root: string,
  projectKey: string,
  sessionId: string,
  events: unknown[],
  extraHeader: Record<string, unknown> = {},
): Promise<string> {
  const sessionDir = join(root, projectKey, sessionId);
  await mkdir(sessionDir, { recursive: true });
  const header = {
    type: 'session',
    version: 4,
    id: sessionId,
    createdAt: Date.parse('2026-12-21T08:00:00.000Z'),
    cwd: '/workspace/dsh-app',
    isSeeded: false,
    delegationDepth: 0,
    ...extraHeader,
  };
  const frames = [
    zstdFrame(`${JSON.stringify(header)}\n`),
    ...(events.length ? [zstdFrame(`${events.map((e) => JSON.stringify(e)).join('\n')}\n`)] : []),
  ];
  const filePath = join(sessionDir, 'session.v4.jsonl.zstd');
  await writeFile(filePath, Buffer.concat(frames));
  return filePath;
}

describe('DshSync and storage-dsh', () => {
  it('syncs DSH JSONL zstd sessions, deduplicates against live proxy captures, and tracks missing files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-dsh-sync-'));
    const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
    const dshRoot = join(dir, 'dsh-sessions');
    const sync = new DshSync(storage, { roots: [dshRoot], intervalMs: 0 });
    try {
      await storage.waitUntilReady();

      const turn1Time = Date.parse('2026-12-21T08:00:05.000Z');
      const turn2Time = Date.parse('2026-12-21T08:01:05.000Z');
      const events = [
        {
          seq: 0,
          type: 'request/header',
          time: Date.parse('2026-12-21T08:00:01.000Z'),
          data: {
            reason: 'initial',
            header: {
              config: { provider: 'deepseek', model: 'deepseek-v4-pro' },
            },
          },
        },
        {
          seq: 1,
          type: 'user/message',
          time: Date.parse('2026-12-21T08:00:02.000Z'),
          surfaceOp: 'append',
          data: {
            id: 'u1',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'First question' }],
          },
        },
        {
          seq: 2,
          type: 'assistant/message',
          time: turn1Time,
          surfaceOp: 'append',
          data: {
            turn: 0,
            step: 0,
            message: {
              id: 'a1',
              role: 'assistant',
              source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4-pro' },
              content: [{ type: 'text', text: 'First answer from DSH' }],
            },
            stream: [],
            usage: { inputTokens: 100, cacheReadTokens: 200, outputTokens: 50 },
          },
        },
        {
          seq: 3,
          type: 'user/message',
          time: Date.parse('2026-12-21T08:01:00.000Z'),
          surfaceOp: 'append',
          data: {
            id: 'u2',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Second question' }],
          },
        },
        {
          seq: 4,
          type: 'assistant/message',
          time: turn2Time,
          surfaceOp: 'append',
          data: {
            turn: 1,
            step: 0,
            message: {
              id: 'a2',
              role: 'assistant',
              source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4-pro' },
              content: [{ type: 'text', text: 'Second answer from DSH' }],
            },
            stream: [],
            usage: { inputTokens: 120, cacheReadTokens: 300, outputTokens: 60 },
          },
        },
      ];

      // Pre-record Turn 1 as a live DSH proxy capture so DshSync must skip duplicating Turn 1
      // while still importing Turn 2 from disk!
      const liveId = '11111111-1111-4111-8111-111111111111';
      await storage.create({
        id: liveId,
        sessionId: 'dsh-sync-1',
        createdAt: new Date(turn1Time - 1000).toISOString(),
        request: {
          model: 'deepseek-v4-pro',
          messages: [{ role: 'user', content: 'First question' }],
        },
        summary: {
          client: 'dsh',
          provider: 'deepseek',
          model: 'deepseek-v4-pro',
        },
      });
      await storage.complete(liveId, {
        status: 'complete',
        response: {
          model: 'deepseek-v4-pro',
          messages: [{ role: 'assistant', content: 'First answer from DSH' }],
          usage: {
            prompt_tokens: 300,
            completion_tokens: 50,
            total_tokens: 350,
            prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 0 },
          },
          complete: true,
        },
        summary: {
          client: 'dsh',
          responseModel: 'deepseek-v4-pro',
          usage: {
            prompt_tokens: 300,
            completion_tokens: 50,
            total_tokens: 350,
            prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 0 },
          },
          complete: true,
        },
      });

      const filePath = await writeDshZstdSession(
        dshRoot,
        '--workspace-dsh-app--',
        'dsh-sync-1',
        events,
      );
      // Also write a 0-reply session to verify empty DSH sessions are indexed in dsh_sources.
      await writeDshZstdSession(dshRoot, '--workspace-dsh-app--', 'dsh-empty-1', [
        {
          seq: 0,
          type: 'user/message',
          time: Date.parse('2026-12-21T09:00:00.000Z'),
          surfaceOp: 'append',
          data: {
            id: 'u-empty',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Draft prompt with no reply yet' }],
          },
        },
      ]);

      const state = await sync.scan();
      assert.equal(state.phase, 'idle');
      assert.equal(state.failed, 0);
      assert.equal(state.completed, 2);

      const sources = await storage.listDshSources();
      assert.equal(sources.length, 2);
      const src1 = sources.find((s) => s.sessionId === 'dsh-sync-1');
      const srcEmpty = sources.find((s) => s.sessionId === 'dsh-empty-1');
      assert.ok(src1);
      assert.equal(src1.status, 'available');
      assert.equal(src1.replies, 2);
      assert.equal(src1.cwd, '/workspace/dsh-app');
      assert.ok(srcEmpty);
      assert.equal(srcEmpty.replies, 0);
      assert.equal(srcEmpty.firstUser, 'Draft prompt with no reply yet');

      // Session dsh-sync-1 should have exactly 2 records: 1 live capture + 1 imported Turn 2 (NO duplicate Turn 1!).
      const records = await storage.list(['dsh-sync-1']);
      assert.equal(records.length, 2);
      const sourcesSet = new Set(records.map((r) => String(r.summary.source ?? 'proxy')));
      assert.deepEqual(sourcesSet, new Set(['proxy', 'dsh-history']));

      // Re-scanning unchanged files is idempotent and succeeds cleanly.
      const state2 = await sync.scan();
      assert.equal(state2.failed, 0);
      assert.equal(state2.completed, 2);
      assert.equal((await storage.list(['dsh-sync-1'])).length, 2);

      // Removing a session directory on disk marks its dsh_source as 'missing' while keeping imported records.
      await rm(join(dshRoot, '--workspace-dsh-app--', 'dsh-sync-1'), {
        recursive: true,
        force: true,
      });
      assert.ok(filePath);
      await sync.scan();
      const updatedSources = await storage.listDshSources();
      const missingSrc = updatedSources.find((s) => s.sessionId === 'dsh-sync-1');
      assert.equal(missingSrc?.status, 'missing');
      assert.equal((await storage.list(['dsh-sync-1'])).length, 2);
    } finally {
      await sync.stop();
      await storage.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('integrates DSH sync with Home index, Agent filter, Settings, Trash archive/restore, purge, and active-lock guard', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-dsh-e2e-'));
    const dataDir = join(dir, 'data');
    const piRoot = join(dir, 'pi-sessions');
    const dshRoot = join(dir, 'dsh-sessions');
    await mkdir(piRoot, { recursive: true });
    await mkdir(dshRoot, { recursive: true });

    const turnTime = Date.parse('2026-12-22T10:00:05.000Z');
    const dshFile1 = await writeDshZstdSession(dshRoot, '--workspace-proj--', 'dsh-e2e-1', [
      {
        seq: 0,
        type: 'request/header',
        time: Date.parse('2026-12-22T10:00:01.000Z'),
        data: {
          reason: 'initial',
          header: { config: { provider: 'deepseek', model: 'deepseek-v4-pro' } },
        },
      },
      {
        seq: 1,
        type: 'user/message',
        time: Date.parse('2026-12-22T10:00:02.000Z'),
        surfaceOp: 'append',
        data: {
          id: 'u1',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Summarize DSH architecture' }],
        },
      },
      {
        seq: 2,
        type: 'assistant/message',
        time: turnTime,
        surfaceOp: 'append',
        data: {
          turn: 0,
          step: 0,
          message: {
            id: 'a1',
            role: 'assistant',
            source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4-pro' },
            content: [{ type: 'text', text: 'DSH uses Cordis bundles and Zstd JSONL sessions.' }],
          },
          stream: [],
          usage: { inputTokens: 500, cacheReadTokens: 1000, outputTokens: 200 },
        },
      },
      {
        seq: 3,
        type: 'session/title',
        time: Date.parse('2026-12-22T10:00:06.000Z'),
        data: {
          title: 'DSH Architecture Review',
          messageSeqs: [1],
          source: { kind: 'user' },
        },
      },
    ]);
    const originalBytes = await readFile(dshFile1);
    await writeDshZstdSession(dshRoot, '--workspace-proj--', 'dsh-e2e-empty', [
      {
        seq: 0,
        type: 'user/message',
        time: Date.parse('2026-12-22T11:00:00.000Z'),
        surfaceOp: 'append',
        data: {
          id: 'u-e',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Empty DSH draft' }],
        },
      },
    ]);

    const loom = createLoomServer({
      dataDir,
      piRoots: [piRoot],
      dshRoots: [dshRoot],
    });
    await loom.ready();
    await new Promise<void>((resolve) => loom.listen(0, '127.0.0.1', resolve));
    const { port } = loom.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Settings exposes dshRoots.
      const settingsRes = await fetch(`${base}/api/settings`);
      assert.equal(settingsRes.status, 200);
      const settingsBody = (await settingsRes.json()) as { info: { dshRoots: string[] } };
      assert.deepEqual(settingsBody.info.dshRoots, [dshRoot]);

      // Trigger DSH sync explicitly.
      const syncRes = await fetch(`${base}/api/dsh/sync`, { method: 'POST' });
      assert.equal(syncRes.status, 200);
      const syncBody = (await syncRes.json()) as { ok: boolean; completed: number; failed: number };
      assert.equal(syncBody.ok, true);
      assert.equal(syncBody.completed, 2);
      assert.equal(syncBody.failed, 0);

      // /api/pi/sync also exposes dsh sync status.
      const piSyncRes = await fetch(`${base}/api/pi/sync`);
      assert.equal(piSyncRes.status, 200);
      const piSyncBody = (await piSyncRes.json()) as { dsh?: { completed: number } };
      assert.equal(piSyncBody.dsh?.completed, 2);

      // Wait for Home index background refresh to populate both DSH rows.
      let dshRows: Array<Record<string, unknown>> = [];
      let selectableDshTotal = 0;
      const homeDeadline = Date.now() + 15_000;
      while (Date.now() < homeDeadline) {
        const homeRes = await fetch(`${base}/api/home/sessions?format=summary&agent=dsh`);
        assert.equal(homeRes.status, 200);
        const homeBody = (await homeRes.json()) as {
          rows: Array<Record<string, unknown>>;
          selectableDshTotal?: number;
        };
        dshRows = homeBody.rows;
        selectableDshTotal = Number(homeBody.selectableDshTotal ?? 0);
        if (dshRows.length === 2) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(dshRows.length, 2);
      assert.equal(selectableDshTotal, 2);

      // Pi and Proxy filters must NOT include DSH sessions.
      const piHome = (await (
        await fetch(`${base}/api/home/sessions?format=summary&agent=pi`)
      ).json()) as { rows: unknown[] };
      assert.equal(piHome.rows.length, 0);
      const proxyHome = (await (
        await fetch(`${base}/api/home/sessions?format=summary&agent=proxy`)
      ).json()) as { rows: unknown[] };
      assert.equal(proxyHome.rows.length, 0);

      const mainRow = dshRows.find((r) => r.sessionId === 'dsh-e2e-1');
      assert.ok(mainRow);
      assert.equal(mainRow.sessionName, 'DSH Architecture Review');
      assert.equal(mainRow.requests, 1);
      assert.equal(mainRow.tokens, 1700);
      assert.ok(Number((mainRow.cost as { amount: number }).amount) > 0);

      // Detail endpoint loads the reconstructed DSH turn cleanly.
      const reqList = (await (
        await fetch(`${base}/api/requests?session=dsh-e2e-1`)
      ).json()) as Array<{
        id: string;
        source: string;
      }>;
      assert.equal(reqList.length, 1);
      assert.equal(reqList[0]?.source, 'dsh-history');
      const detail = (await (await fetch(`${base}/api/requests/${reqList[0]!.id}`)).json()) as {
        request: { messages: Array<{ role: string }> };
        response: { messages: Array<{ role: string }> };
      };
      assert.equal(detail.request.messages.length, 1);
      assert.equal(detail.response.messages[0]?.role, 'assistant');

      // 1. Plain delete (keeps local DSH dir on disk) -> moves to Trash and stays suppressed across rescan.
      const plainDelRes = await fetch(`${base}/api/home/sessions/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessions: [{ sessionId: 'dsh-e2e-1', key: 'session:dsh-e2e-1' }],
          archiveDshFiles: false,
        }),
      });
      assert.equal(plainDelRes.status, 200);
      assert.equal(existsSync(dshFile1), true);
      await fetch(`${base}/api/dsh/sync`, { method: 'POST' });
      const activeAfterPlainDel = (await (
        await fetch(`${base}/api/home/sessions?format=summary&agent=dsh`)
      ).json()) as { rows: Array<{ sessionId: string }> };
      assert.deepEqual(
        activeAfterPlainDel.rows.map((r) => r.sessionId),
        ['dsh-e2e-empty'],
      );

      // Restore plain-deleted DSH session from Trash -> immediately returns to Active.
      const restorePlainRes = await fetch(`${base}/api/home/sessions/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'session:dsh-e2e-1', sessionId: 'dsh-e2e-1' }),
      });
      assert.equal(restorePlainRes.status, 200);
      const activeAfterRestore = (await (
        await fetch(`${base}/api/home/sessions?format=summary&agent=dsh`)
      ).json()) as { rows: Array<{ sessionId: string }> };
      assert.equal(activeAfterRestore.rows.length, 2);

      // 2. Opt-in delete WITH local DSH dir archive -> removes dir from disk and archives in dsh-trash.
      const archiveDelRes = await fetch(`${base}/api/home/sessions/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessions: [{ sessionId: 'dsh-e2e-1', key: 'session:dsh-e2e-1' }],
          archiveDshFiles: true,
        }),
      });
      assert.equal(archiveDelRes.status, 200);
      const archiveDelBody = (await archiveDelRes.json()) as { archivedDshCount: number };
      assert.equal(archiveDelBody.archivedDshCount, 1);
      assert.equal(existsSync(dshFile1), false);
      const trashArchives = await readdir(dshTrashDir(dataDir));
      assert.equal(trashArchives.length, 1);

      const trashView = (await (
        await fetch(`${base}/api/home/sessions?format=summary&view=trash&agent=dsh`)
      ).json()) as {
        rows: Array<{
          sessionId: string;
          trashKind?: string;
          dshFileArchived?: { archiveName: string };
        }>;
      };
      assert.equal(trashView.rows.length, 1);
      assert.equal(trashView.rows[0]?.trashKind, 'dsh');
      assert.ok(trashView.rows[0]?.dshFileArchived?.archiveName);

      // Restore archived DSH session via batch restore -> extracts byte-for-byte in-place and removes archive!
      const restoreArchivedRes = await fetch(`${base}/api/home/sessions/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessions: [{ key: 'session:dsh-e2e-1', sessionId: 'dsh-e2e-1' }],
        }),
      });
      assert.equal(restoreArchivedRes.status, 200);
      const restoreArchivedBody = (await restoreArchivedRes.json()) as {
        restoredFromArchiveCount: number;
      };
      assert.equal(restoreArchivedBody.restoredFromArchiveCount, 1);
      assert.equal(existsSync(dshFile1), true);
      assert.deepEqual(await readFile(dshFile1), originalBytes);
      assert.equal((await readdir(dshTrashDir(dataDir))).length, 0);

      // 3. Reopening a plain-deleted DSH session (new event appended on disk) automatically revives it!
      await fetch(`${base}/api/home/sessions/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessions: [{ sessionId: 'dsh-e2e-1', key: 'session:dsh-e2e-1' }],
          archiveDshFiles: false,
        }),
      });
      const extraEvent = {
        seq: 4,
        type: 'assistant/message',
        time: Date.parse('2026-12-22T12:00:00.000Z'),
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 0,
          message: {
            id: 'a2',
            role: 'assistant',
            source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4-pro' },
            content: [{ type: 'text', text: 'Continued session after delete!' }],
          },
          stream: [],
          usage: { inputTokens: 100, outputTokens: 20 },
        },
      };
      await appendFile(dshFile1, zstdFrame(`${JSON.stringify(extraEvent)}\n`));
      await fetch(`${base}/api/dsh/sync`, { method: 'POST' });
      const revivedRequests = (await (
        await fetch(`${base}/api/requests?session=dsh-e2e-1`)
      ).json()) as Array<{ id: string }>;
      assert.equal(revivedRequests.length, 2);

      // 4. Archive & purge removes archive file from dsh-trash cleanly.
      await fetch(`${base}/api/home/sessions/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessions: [{ sessionId: 'dsh-e2e-empty', key: 'session:dsh-e2e-empty' }],
          archiveDshFiles: true,
        }),
      });
      assert.equal((await readdir(dshTrashDir(dataDir))).length, 1);
      const purgeRes = await fetch(`${base}/api/home/sessions/purge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessions: [{ key: 'session:dsh-e2e-empty', sessionId: 'dsh-e2e-empty' }],
        }),
      });
      assert.equal(purgeRes.status, 200);
      assert.equal((await readdir(dshTrashDir(dataDir))).length, 0);

      // 5. Active flock guard blocks deleting a running DSH session on Linux.
      if (process.platform === 'linux') {
        const hasFlock = await execFileAsync('which', ['flock'])
          .then(() => true)
          .catch(() => false);
        if (hasFlock) {
          const lockPath = join(dshRoot, '--workspace-proj--', 'dsh-e2e-1', 'session.lock');
          await writeFile(lockPath, '');
          const holder = spawn(
            'flock',
            [
              '-x',
              lockPath,
              process.execPath,
              '-e',
              "console.log('LOCKED'); process.stdin.resume();",
            ],
            { stdio: ['pipe', 'pipe', 'ignore'] },
          );
          const holderExited = once(holder, 'exit').catch(() => undefined);
          try {
            await new Promise<void>((resolveReady, rejectReady) => {
              holder.stdout.on('data', (chunk: Buffer) => {
                if (chunk.toString('utf8').includes('LOCKED')) resolveReady();
              });
              holder.once('error', rejectReady);
              holder.once('exit', () => rejectReady(new Error('flock exited early')));
            });
            const blockedRes = await fetch(`${base}/api/home/sessions/delete`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                sessions: [{ sessionId: 'dsh-e2e-1', key: 'session:dsh-e2e-1' }],
                archiveDshFiles: true,
              }),
            });
            assert.equal(blockedRes.status, 409);
            const blockedBody = (await blockedRes.json()) as { activeBlocked: string[] };
            assert.deepEqual(blockedBody.activeBlocked, ['dsh-e2e-1']);
            assert.equal(existsSync(dshFile1), true);
          } finally {
            holder.stdin.end();
            const killFallback = setTimeout(() => {
              if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
            }, 2000);
            killFallback.unref();
            await holderExited;
            clearTimeout(killFallback);
          }
        }
      }
    } finally {
      loom.closeAllConnections();
      await new Promise<void>((resolve) => loom.close(() => resolve()));
      await loom.shutdown(5000);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
