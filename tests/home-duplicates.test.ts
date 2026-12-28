import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLoomServer } from '../src/server.ts';

function piSessionJsonl(
  sessionId: string,
  cwd: string,
  prompt: string,
  timestamp: string,
  tokens = 100,
): string {
  return `${[
    JSON.stringify({
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp,
      cwd,
    }),
    JSON.stringify({
      type: 'message',
      id: 'u1',
      parentId: null,
      timestamp,
      message: {
        role: 'user',
        content: [{ type: 'text', text: prompt }],
      },
    }),
    JSON.stringify({
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp,
      message: {
        role: 'assistant',
        model: 'gpt-5',
        provider: 'openai',
        timestamp: Date.parse(timestamp),
        content: [{ type: 'text', text: 'ok' }],
        usage: { input: tokens, output: 10, totalTokens: tokens + 10 },
      },
    }),
  ].join('\n')}\n`;
}

async function listen(server: ReturnType<typeof createLoomServer>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

test('GET /api/home/sessions?filter=duplicates groups duplicate titles with counts, totals, and pagination', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-home-dups-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  const repoA = join(root, 'repo-a');
  await mkdir(repoA, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  // 3 duplicates of "Fix login bug" (different whitespace/casing), 2 duplicates of "Refactor CI", 1 unique
  await writeFile(
    join(repoA, 'dup-a1.jsonl'),
    piSessionJsonl('dup-a1', '/repo/a', 'Fix login bug', '2026-04-01T10:00:00.000Z', 100),
  );
  await writeFile(
    join(repoA, 'dup-a2.jsonl'),
    piSessionJsonl('dup-a2', '/repo/a', '  Fix   login bug ', '2026-04-02T10:00:00.000Z', 200),
  );
  await writeFile(
    join(repoA, 'dup-a3.jsonl'),
    piSessionJsonl('dup-a3', '/repo/b', 'fix login bug', '2026-04-03T10:00:00.000Z', 300),
  );
  await writeFile(
    join(repoA, 'dup-b1.jsonl'),
    piSessionJsonl('dup-b1', '/repo/a', 'Refactor CI', '2026-04-01T12:00:00.000Z', 50),
  );
  await writeFile(
    join(repoA, 'dup-b2.jsonl'),
    piSessionJsonl('dup-b2', '/repo/a', 'Refactor CI', '2026-04-04T12:00:00.000Z', 70),
  );
  await writeFile(
    join(repoA, 'unique-1.jsonl'),
    piSessionJsonl('unique-1', '/repo/a', 'Only once title', '2026-04-05T12:00:00.000Z', 400),
  );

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

    // Wait until all 6 sessions are indexed with resolved titles
    for (let i = 0; i < 300; i++) {
      const res = await fetch(`${base}/api/home/sessions?page=0&limit=20&format=summary`);
      const body = (await res.json()) as {
        total: number;
        rows: Array<{ firstUser?: string | null; sessionName?: string | null }>;
      };
      if (body.total >= 6 && body.rows.every((r) => Boolean(r.firstUser || r.sessionName))) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // Invalid filter rejected with 400
    const badRes = await fetch(
      `${base}/api/home/sessions?page=0&limit=20&format=summary&filter=invalid`,
    );
    assert.equal(badRes.status, 400);

    // Duplicate groups query (default sort: updated desc)
    const dupRes = await fetch(
      `${base}/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary&filter=duplicates`,
    );
    assert.equal(dupRes.status, 200);
    const dupBody = (await dupRes.json()) as {
      total: number;
      duplicateGroupTotal: number;
      duplicateSessionTotal: number;
      olderDuplicateTotal: number;
      olderDuplicatePiTotal: number;
      olderDuplicateLoomTotal: number;
      olderDuplicatePiOnlyGroupTotal: number;
      olderDuplicatePiOnlyNewestPiTotal: number;
      olderDuplicateLoomOnlyGroupTotal: number;
      olderDuplicateLoomOnlyNewestPiTotal: number;
      groups: Array<{
        groupKey: string;
        title: string;
        count: number;
        totalTokens: number;
        latestUpdated: string;
        rows: Array<{ sessionId: string }>;
      }>;
    };
    assert.equal(dupBody.total, 2);
    assert.equal(dupBody.duplicateGroupTotal, 2);
    assert.equal(dupBody.duplicateSessionTotal, 5);
    assert.equal(dupBody.olderDuplicateTotal, 3);
    assert.equal(dupBody.olderDuplicatePiTotal, 3);
    assert.equal(dupBody.olderDuplicateLoomTotal, 0);
    assert.equal(dupBody.olderDuplicatePiOnlyGroupTotal, 2);
    assert.equal(dupBody.olderDuplicatePiOnlyNewestPiTotal, 2);
    assert.equal(dupBody.olderDuplicateLoomOnlyGroupTotal, 0);
    assert.equal(dupBody.olderDuplicateLoomOnlyNewestPiTotal, 0);
    assert.equal(dupBody.groups.length, 2);
    // "Refactor CI" has newest update (Apr 4) so it comes first, followed by "Fix login bug" (Apr 3)
    assert.equal(dupBody.groups[0]?.groupKey, 'refactor ci');
    assert.equal(dupBody.groups[0]?.count, 2);
    assert.deepEqual(
      dupBody.groups[0]?.rows.map((r) => r.sessionId),
      ['dup-b2', 'dup-b1'],
    );
    assert.equal(dupBody.groups[1]?.groupKey, 'fix login bug');
    assert.equal(dupBody.groups[1]?.count, 3);
    assert.deepEqual(
      dupBody.groups[1]?.rows.map((r) => r.sessionId),
      ['dup-a3', 'dup-a2', 'dup-a1'],
    );
    assert.equal(dupBody.groups[1]?.totalTokens, 630); // (100+10)+(200+10)+(300+10)

    // Composes with workspace cwd filter (/repo/b has only 1 "Fix login bug", so 0 duplicate groups)
    const cwdRes = await fetch(
      `${base}/api/home/sessions?page=0&limit=20&format=summary&filter=duplicates&cwd=${encodeURIComponent('/repo/b')}`,
    );
    const cwdBody = (await cwdRes.json()) as { total: number; groups: unknown[] };
    assert.equal(cwdBody.total, 0);
    assert.equal(cwdBody.groups.length, 0);

    // Pagination by group (limit=1 -> page 0 has 1 group, page 1 has 1 group)
    const page1Res = await fetch(
      `${base}/api/home/sessions?page=1&limit=1&sort=updated&dir=desc&format=summary&filter=duplicates`,
    );
    const page1Body = (await page1Res.json()) as {
      total: number;
      groups: Array<{ groupKey: string; count: number }>;
    };
    assert.equal(page1Body.total, 2);
    assert.equal(page1Body.groups.length, 1);
    assert.equal(page1Body.groups[0]?.groupKey, 'fix login bug');
    assert.equal(page1Body.groups[0]?.count, 3);

    // Invalid delete filter rejected with 400
    const badDelRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allMatching: true, filter: 'invalid_filter' }),
    });
    assert.equal(badDelRes.status, 400);

    // Global delete of older duplicates keeps newest in every group plus unique sessions
    const delRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allMatching: true, filter: 'duplicates_older' }),
    });
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as {
      ok: boolean;
      purged: Array<{ sessionId: string }>;
    };
    assert.equal(delBody.ok, true);
    assert.deepEqual(delBody.purged.map((p) => p.sessionId).sort(), ['dup-a1', 'dup-a2', 'dup-b1']);

    // Remaining active sessions should be the newest of each group + unique-1, and 0 duplicate groups left
    const afterRes = await fetch(`${base}/api/home/sessions?page=0&limit=20&format=summary`);
    const afterBody = (await afterRes.json()) as {
      total: number;
      rows: Array<{ sessionId: string }>;
    };
    assert.equal(afterBody.total, 3);
    assert.deepEqual(afterBody.rows.map((r) => r.sessionId).sort(), [
      'dup-a3',
      'dup-b2',
      'unique-1',
    ]);
    const afterDupRes = await fetch(
      `${base}/api/home/sessions?page=0&limit=20&format=summary&filter=duplicates`,
    );
    const afterDupBody = (await afterDupRes.json()) as {
      total: number;
      olderDuplicateTotal: number;
    };
    assert.equal(afterDupBody.total, 0);
    assert.equal(afterDupBody.olderDuplicateTotal, 0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
