import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createLoomServer } from '../src/server.ts';
import type { CrossEnvDetectionResult } from '../src/wsl-bridge.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('cross-environment API routes (/api/settings/cross-env)', () => {
  it('detects peer environments and toggles history sync and live capture', async () => {
    const root = makeTempDir('loom-crossenv-routes-');
    const mntRoot = join(root, 'mnt');
    const winUser = join(mntRoot, 'c', 'Users', 'alice');
    const codexDir = join(winUser, '.codex');
    const agyBrain = join(winUser, '.gemini', 'antigravity', 'brain');
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(agyBrain, { recursive: true });
    writeFileSync(join(codexDir, 'config.toml'), 'model = "gpt-5.3-codex"\n', 'utf8');

    const server = createLoomServer({
      dataDir: join(root, 'data'),
      piRoots: [join(root, 'pi')],
      dshRoots: [join(root, 'dsh')],
      hermesRoots: [join(root, 'hermes')],
      opencodeRoots: [join(root, 'opencode')],
      codexRoots: [join(root, 'codex')],
      openclawRoots: [join(root, 'openclaw')],
      antigravityRoots: [join(root, 'antigravity')],
      crossEnvDetection: {
        platform: 'linux',
        env: { WSL_DISTRO_NAME: 'Ubuntu' },
        mntRoot,
        runCommand: async () => ({
          exitCode: 0,
          stdout: Buffer.from('C:\\Users\\alice\r\n', 'utf8'),
          stderr: Buffer.alloc(0),
        }),
      },
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      await server.ready();

      // 1. GET /api/settings/cross-env detects Windows host user + agents.
      const detectRes = await fetch(`${baseUrl}/api/settings/cross-env`);
      assert.equal(detectRes.status, 200);
      const detected = (await detectRes.json()) as CrossEnvDetectionResult;
      assert.equal(detected.hostKind, 'wsl');
      assert.equal(detected.supported, true);
      assert.equal(detected.environments.length, 1);
      assert.equal(detected.environments[0]?.id, 'windows:alice');

      // 2. Toggle Codex history sync ON -> persisted & reflected in GET /api/settings.
      const histOnRes = await fetch(`${baseUrl}/api/settings/cross-env/toggle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          environmentId: 'windows:alice',
          agent: 'codex',
          mode: 'history',
          enabled: true,
        }),
      });
      assert.equal(histOnRes.status, 200);
      const histOnBody = (await histOnRes.json()) as {
        result: CrossEnvDetectionResult;
        settings: { crossEnv: { extraRoots: Record<string, string[]> } };
      };
      assert.deepEqual(histOnBody.settings.crossEnv.extraRoots.codex, [codexDir]);
      assert.equal(
        histOnBody.result.environments[0]?.agents.find((a) => a.id === 'codex')?.historySyncEnabled,
        true,
      );

      // 3. Toggle Codex history sync OFF -> removed from extraRoots.
      const histOffRes = await fetch(`${baseUrl}/api/settings/cross-env/toggle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          environmentId: 'windows:alice',
          agent: 'codex',
          mode: 'history',
          enabled: false,
        }),
      });
      assert.equal(histOffRes.status, 200);
      const histOffBody = (await histOffRes.json()) as {
        result: CrossEnvDetectionResult;
        settings: { crossEnv: { extraRoots: Record<string, string[]> } };
      };
      assert.equal(histOffBody.settings.crossEnv.extraRoots.codex, undefined);
      assert.equal(
        histOffBody.result.environments[0]?.agents.find((a) => a.id === 'codex')
          ?.historySyncEnabled,
        false,
      );

      // 4. Toggle Windows Codex live capture ON then OFF.
      const liveCodexOn = await fetch(`${baseUrl}/api/settings/cross-env/toggle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          environmentId: 'windows:alice',
          agent: 'codex',
          mode: 'live',
          enabled: true,
        }),
      });
      assert.equal(liveCodexOn.status, 200);
      assert.match(readFileSync(join(codexDir, 'config.toml'), 'utf8'), /\/proxy\/@codex\//u);
      assert.equal(existsSync(join(codexDir, 'hooks.json')), false);

      const liveCodexOff = await fetch(`${baseUrl}/api/settings/cross-env/toggle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          environmentId: 'windows:alice',
          agent: 'codex',
          mode: 'live',
          enabled: false,
        }),
      });
      assert.equal(liveCodexOff.status, 200);
      assert.equal(
        readFileSync(join(codexDir, 'config.toml'), 'utf8').trim(),
        'model = "gpt-5.3-codex"',
      );

      // 5. Toggle Windows Antigravity live capture ON -> installs plugin AND auto-enables history sync.
      const liveAgyOn = await fetch(`${baseUrl}/api/settings/cross-env/toggle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          environmentId: 'windows:alice',
          agent: 'antigravity',
          mode: 'live',
          enabled: true,
        }),
      });
      assert.equal(liveAgyOn.status, 200);
      const liveAgyBody = (await liveAgyOn.json()) as {
        result: CrossEnvDetectionResult;
        settings: { crossEnv: { extraRoots: Record<string, string[]> } };
      };
      const agyAfter = liveAgyBody.result.environments[0]?.agents.find(
        (a) => a.id === 'antigravity',
      );
      assert.equal(agyAfter?.liveConnected, true);
      assert.equal(agyAfter?.historySyncEnabled, true);
      assert.deepEqual(liveAgyBody.settings.crossEnv.extraRoots.antigravity, [agyBrain]);

      // 6. Validation errors return 400 / 404 / 405.
      const badMethod = await fetch(`${baseUrl}/api/settings/cross-env/toggle`, { method: 'GET' });
      assert.equal(badMethod.status, 405);

      const badMode = await fetch(`${baseUrl}/api/settings/cross-env/toggle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          environmentId: 'windows:alice',
          agent: 'codex',
          mode: 'invalid',
          enabled: true,
        }),
      });
      assert.equal(badMode.status, 400);

      const missingEnv = await fetch(`${baseUrl}/api/settings/cross-env/toggle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          environmentId: 'windows:nobody',
          agent: 'codex',
          mode: 'history',
          enabled: true,
        }),
      });
      assert.equal(missingEnv.status, 404);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await server.shutdown();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
