import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  defaultLoomSettings,
  normalizeLoomSettings,
  validateLoomSettingsPatch,
} from '../src/context-edit-types.ts';
import { createLoomServer } from '../src/server.ts';
import { Storage } from '../src/storage.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('crossEnv.extraRoots settings validation and persistence', () => {
  it('defaults to empty extraRoots and normalizes/deduplicates valid absolute paths', () => {
    const defaults = defaultLoomSettings();
    assert.deepEqual(defaults.crossEnv, { extraRoots: {} });

    const normalized = normalizeLoomSettings({
      'crossEnv.extraRoots': {
        codex: ['/mnt/c/Users/alice/.codex', '/mnt/c/Users/alice/.codex', 'relative/bad'],
        antigravity: ['\\\\wsl.localhost\\Ubuntu\\home\\wxy\\.gemini\\antigravity\\brain'],
        pi: ['C:\\Users\\alice\\.pi\\agent\\sessions'],
        unknown: ['/mnt/c/ignored'],
      },
    });
    assert.deepEqual(normalized.crossEnv.extraRoots, {
      codex: ['/mnt/c/Users/alice/.codex'],
      antigravity: ['\\\\wsl.localhost\\Ubuntu\\home\\wxy\\.gemini\\antigravity\\brain'],
      pi: ['C:\\Users\\alice\\.pi\\agent\\sessions'],
    });
  });

  it('validates crossEnv.extraRoots patches and rejects invalid agents or paths', () => {
    const ok = validateLoomSettingsPatch({
      crossEnv: {
        extraRoots: {
          codex: ['/mnt/c/Users/1/.codex'],
          dsh: [],
        },
      },
    });
    assert.deepEqual(ok['crossEnv.extraRoots'], {
      codex: ['/mnt/c/Users/1/.codex'],
    });

    assert.throws(
      () =>
        validateLoomSettingsPatch({
          crossEnv: { extraRoots: { hermes: ['/mnt/c/Users/1/.hermes'] } },
        }),
      /Invalid crossEnv\.extraRoots agent/u,
    );
    assert.throws(
      () =>
        validateLoomSettingsPatch({
          crossEnv: { extraRoots: { codex: ['relative/path'] } },
        }),
      /invalid path/u,
    );
  });

  it('persists crossEnv.extraRoots in SQLite across storage reopen', () => {
    const dir = makeTempDir('loom-crossenv-store-');
    try {
      const dbPath = join(dir, 'loom.sqlite');
      const s1 = new Storage(dbPath);
      const updated = s1.updateLoomSettings({
        crossEnv: {
          extraRoots: {
            codex: ['/mnt/c/Users/1/.codex'],
            pi: ['/mnt/c/Users/1/.pi/agent/sessions'],
          },
        },
      });
      assert.deepEqual(updated.crossEnv.extraRoots, {
        codex: ['/mnt/c/Users/1/.codex'],
        pi: ['/mnt/c/Users/1/.pi/agent/sessions'],
      });
      s1.close();

      const s2 = new Storage(dbPath);
      const reloaded = s2.getLoomSettings();
      assert.deepEqual(reloaded.crossEnv.extraRoots, {
        codex: ['/mnt/c/Users/1/.codex'],
        pi: ['/mnt/c/Users/1/.pi/agent/sessions'],
      });
      s2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hot-updates sync roots and scans newly added cross-env roots via PUT /api/settings', async () => {
    const dir = makeTempDir('loom-crossenv-server-');
    const baseCodex = join(dir, 'base-codex');
    const peerCodex = join(dir, 'peer-codex');
    const peerSessionDir = join(peerCodex, 'sessions', '2026', '12', '31');
    mkdirSync(baseCodex, { recursive: true });
    mkdirSync(peerSessionDir, { recursive: true });
    const sessionId = '11111111-2222-3333-4444-555555555555';
    writeFileSync(
      join(peerSessionDir, `rollout-2026-12-31T00-00-00-${sessionId}.jsonl`),
      `${[
        JSON.stringify({
          timestamp: '2026-12-31T00:00:00.000Z',
          type: 'session_meta',
          payload: { id: sessionId, cwd: '/workspace/demo' },
        }),
        JSON.stringify({
          timestamp: '2026-12-31T00:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Hello from peer codex' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-31T00:00:02.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Hi back!' }],
          },
        }),
      ].join('\n')}\n`,
      'utf8',
    );

    const server = createLoomServer({
      dataDir: join(dir, 'data'),
      piRoots: [join(dir, 'pi')],
      dshRoots: [join(dir, 'dsh')],
      hermesRoots: [join(dir, 'hermes')],
      opencodeRoots: [join(dir, 'opencode')],
      codexRoots: [baseCodex],
      openclawRoots: [join(dir, 'openclaw')],
      antigravityRoots: [join(dir, 'antigravity')],
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
      await server.ready();
      server.startSync();

      const putRes = await fetch(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          crossEnv: {
            extraRoots: {
              codex: [peerCodex],
            },
          },
        }),
      });
      assert.equal(putRes.status, 200);

      const getRes = await fetch(`${baseUrl}/api/settings`);
      assert.equal(getRes.status, 200);
      const settingsPayload = (await getRes.json()) as {
        settings: { crossEnv: { extraRoots: Record<string, string[]> } };
        info: { agentRoots: Record<string, string[]> };
      };
      assert.deepEqual(settingsPayload.settings.crossEnv.extraRoots.codex, [peerCodex]);
      assert.ok(settingsPayload.info.agentRoots.codex?.includes(peerCodex));

      // Wait briefly for the hot-triggered Codex scan to ingest the peer session.
      let found = false;
      for (let i = 0; i < 60; i++) {
        const listRes = await fetch(`${baseUrl}/api/home/sessions?format=summary&agent=codex`);
        const listJson = (await listRes.json()) as {
          rows?: Array<{ sessionId: string; firstUser?: string | null }>;
        };
        if (listJson.rows?.some((s) => s.sessionId === sessionId)) {
          found = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(found, true, 'Expected peer Codex session to be imported after hot-adding root');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await server.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
