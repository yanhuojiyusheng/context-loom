import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createLoomServer } from '../src/server.ts';
import {
  annotateHomeRowEnvironment,
  inferSessionEnvironment,
  isHomeSessionEnvFilter,
} from '../src/session-env.ts';
import { Storage } from '../src/storage.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('session environment classification (Windows vs WSL)', () => {
  it('validates env filters', () => {
    assert.equal(isHomeSessionEnvFilter(''), true);
    assert.equal(isHomeSessionEnvFilter('windows'), true);
    assert.equal(isHomeSessionEnvFilter('wsl'), true);
    assert.equal(isHomeSessionEnvFilter('macos'), false);
    assert.equal(isHomeSessionEnvFilter(null), false);
  });

  it('classifies synced roots with higher priority than cwd', () => {
    const wslHost = { kind: 'wsl' as const, distro: 'Ubuntu' };
    // WSL agent working on a /mnt/c folder is still a WSL session.
    assert.deepEqual(
      inferSessionEnvironment(
        {
          cwd: '/mnt/c/Users/alice/project',
          agentSource: { root: '/home/wxy/.codex' },
        },
        wslHost,
      ),
      { env: 'wsl', distro: 'Ubuntu' },
    );

    // Synced Windows Codex root from WSL classifies as Windows.
    assert.deepEqual(
      inferSessionEnvironment(
        {
          cwd: 'C:\\Users\\alice\\project',
          agentSource: { root: '/mnt/c/Users/alice/.codex' },
        },
        wslHost,
      ),
      { env: 'windows' },
    );

    // Synced WSL root from Windows classifies as WSL with distro extracted from UNC path.
    const winHost = { kind: 'windows' as const };
    assert.deepEqual(
      inferSessionEnvironment(
        {
          cwd: '/home/wxy/work',
          agentSource: { root: '\\\\wsl.localhost\\Ubuntu-24.04\\home\\wxy\\.codex' },
        },
        winHost,
      ),
      { env: 'wsl', distro: 'Ubuntu-24.04' },
    );

    // Local Windows root on Windows classifies as Windows.
    assert.deepEqual(
      inferSessionEnvironment(
        {
          cwd: 'D:\\repo',
          source: { root: 'C:\\Users\\alice\\.pi\\agent\\sessions' },
        },
        winHost,
      ),
      { env: 'windows' },
    );
  });

  it('falls back to cwd for live proxy sessions and returns undefined on other OS hosts', () => {
    const wslHost = { kind: 'wsl' as const, distro: 'Ubuntu' };
    // Live-captured Windows Codex Desktop session with Windows drive cwd on WSL host.
    assert.deepEqual(inferSessionEnvironment({ cwd: 'C:\\Users\\1\\repo' }, wslHost), {
      env: 'windows',
    });
    // Live-captured WSL session with POSIX cwd on WSL host.
    assert.deepEqual(inferSessionEnvironment({ cwd: '/home/wxy/repo' }, wslHost), {
      env: 'wsl',
      distro: 'Ubuntu',
    });

    // Native macOS / non-WSL Linux host with ordinary POSIX paths returns undefined (no clutter).
    const otherHost = { kind: 'other' as const };
    assert.equal(inferSessionEnvironment({ cwd: '/Users/alice/repo' }, otherHost), undefined);
    // Explicit Windows/WSL UNC path still classifies cleanly even on other hosts.
    assert.deepEqual(
      annotateHomeRowEnvironment({ cwd: '\\\\wsl.localhost\\Debian\\home\\bob' }, otherHost),
      { cwd: '\\\\wsl.localhost\\Debian\\home\\bob', env: 'wsl', envDistro: 'Debian' },
    );
  });

  it('filters Home summary pages by env=windows and env=wsl via /api/home/sessions', async () => {
    const dir = makeTempDir('loom-home-env-');
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });

    // Seed two sessions before starting the server: one with Windows cwd, one with WSL UNC cwd.
    const db = new Storage(join(dataDir, 'loom.sqlite'));
    try {
      db.create({
        id: 'rec-win-1',
        sessionId: 'sess-win-1',
        createdAt: '2026-12-31T01:00:00.000Z',
        request: {
          model: 'gpt-5.3-codex',
          messages: [{ role: 'user', content: 'Windows task' }],
        },
        summary: {
          client: 'codex',
          cwd: 'C:\\Users\\alice\\project',
          firstUser: 'Windows task',
          model: 'gpt-5.3-codex',
        },
      });
      db.create({
        id: 'rec-wsl-1',
        sessionId: 'sess-wsl-1',
        createdAt: '2026-12-31T02:00:00.000Z',
        request: {
          model: 'gpt-5.3-codex',
          messages: [{ role: 'user', content: 'WSL task' }],
        },
        summary: {
          client: 'codex',
          cwd: '\\\\wsl.localhost\\Ubuntu\\home\\wxy\\project',
          firstUser: 'WSL task',
          model: 'gpt-5.3-codex',
        },
      });
      db.refreshHomeSessions(['sess-win-1', 'sess-wsl-1']);
    } finally {
      db.close();
    }

    const server = createLoomServer({
      dataDir,
      piRoots: [join(dir, 'pi')],
      dshRoots: [join(dir, 'dsh')],
      hermesRoots: [join(dir, 'hermes')],
      opencodeRoots: [join(dir, 'opencode')],
      codexRoots: [join(dir, 'codex')],
      openclawRoots: [join(dir, 'openclaw')],
      antigravityRoots: [join(dir, 'antigravity')],
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      await server.ready();

      const allRes = await fetch(`${baseUrl}/api/home/sessions?format=summary`);
      assert.equal(allRes.status, 200);
      const allBody = (await allRes.json()) as {
        availableEnvs?: string[];
        availableAgentEnvs?: Record<string, string[]>;
        rows: Array<{ sessionId: string; env?: string; envDistro?: string }>;
      };
      assert.deepEqual(allBody.availableEnvs, ['windows', 'wsl']);
      assert.deepEqual(allBody.availableAgentEnvs?.codex, ['windows', 'wsl']);
      const winRow = allBody.rows.find((r) => r.sessionId === 'sess-win-1');
      const wslRow = allBody.rows.find((r) => r.sessionId === 'sess-wsl-1');
      assert.equal(winRow?.env, 'windows');
      assert.equal(wslRow?.env, 'wsl');
      assert.equal(wslRow?.envDistro, 'Ubuntu');

      const onlyWinRes = await fetch(`${baseUrl}/api/home/sessions?format=summary&env=windows`);
      assert.equal(onlyWinRes.status, 200);
      const onlyWinBody = (await onlyWinRes.json()) as {
        availableEnvs?: string[];
        rows: Array<{ sessionId: string; env?: string }>;
      };
      assert.deepEqual(
        onlyWinBody.rows.map((r) => r.sessionId),
        ['sess-win-1'],
      );
      assert.deepEqual(onlyWinBody.availableEnvs, ['windows', 'wsl']);

      const onlyWslRes = await fetch(`${baseUrl}/api/home/sessions?format=summary&env=wsl`);
      assert.equal(onlyWslRes.status, 200);
      const onlyWslBody = (await onlyWslRes.json()) as {
        rows: Array<{ sessionId: string; env?: string }>;
      };
      assert.deepEqual(
        onlyWslBody.rows.map((r) => r.sessionId),
        ['sess-wsl-1'],
      );

      const badEnvRes = await fetch(`${baseUrl}/api/home/sessions?format=summary&env=invalid`);
      assert.equal(badEnvRes.status, 400);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await server.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
