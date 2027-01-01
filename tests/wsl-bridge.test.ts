import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AgentToggleError } from '../src/agent-integrations.ts';
import { buildTaggedProxyUrl } from '../src/agent-registry.ts';
import { CODEX_MANAGED_STATE_FILENAME } from '../src/codex-config.ts';
import {
  type CrossEnvCommandRunner,
  detectCrossEnvIntegrations,
  detectHostEnvironment,
  detectPeerEnvironments,
  isWslEnvironment,
  parseWslDistroList,
  toggleCrossEnvLiveIntegration,
  windowsPathToWsl,
  wslPathToWindowsFileUrl,
  wslPathToWindowsPath,
} from '../src/wsl-bridge.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('wsl-bridge helpers', () => {
  it('detects WSL via env vars or /proc/version and returns false on non-Linux', () => {
    assert.equal(
      isWslEnvironment({ platform: 'darwin', env: { WSL_DISTRO_NAME: 'Ubuntu' } }),
      false,
    );
    assert.equal(
      isWslEnvironment({ platform: 'win32', env: { WSL_DISTRO_NAME: 'Ubuntu' } }),
      false,
    );
    assert.equal(
      isWslEnvironment({ platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' }, procVersion: '' }),
      true,
    );
    assert.equal(
      isWslEnvironment({
        platform: 'linux',
        env: {},
        procVersion: 'Linux 6.6.87-microsoft-standard-WSL2',
      }),
      true,
    );
    assert.equal(
      isWslEnvironment({ platform: 'linux', env: {}, procVersion: 'Linux 6.8.0-generic' }),
      false,
    );

    assert.deepEqual(
      detectHostEnvironment({
        platform: 'linux',
        env: { WSL_DISTRO_NAME: 'Ubuntu-24.04' },
        procVersion: '',
      }),
      { kind: 'wsl', distro: 'Ubuntu-24.04' },
    );
    assert.deepEqual(detectHostEnvironment({ platform: 'win32', env: {} }), { kind: 'windows' });
    assert.deepEqual(detectHostEnvironment({ platform: 'darwin', env: {}, procVersion: '' }), {
      kind: 'other',
    });
  });

  it('parses UTF-16LE and UTF-8 wsl.exe -l -q output and skips docker-desktop distros', () => {
    const utf16WithBom = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(
        'Ubuntu\r\nDebian\r\ndocker-desktop\r\ndocker-desktop-data\r\nUbuntu\r\n',
        'utf16le',
      ),
    ]);
    assert.deepEqual(parseWslDistroList(utf16WithBom), ['Ubuntu', 'Debian']);

    const utf16NoBom = Buffer.from('Ubuntu-24.04\r\nArch\r\n', 'utf16le');
    assert.deepEqual(parseWslDistroList(utf16NoBom), ['Ubuntu-24.04', 'Arch']);

    const utf8 = Buffer.from('Ubuntu\nFedora\n', 'utf8');
    assert.deepEqual(parseWslDistroList(utf8), ['Ubuntu', 'Fedora']);
  });

  it('converts Windows drive paths to WSL /mnt paths and WSL paths to Windows UNC/file URLs', () => {
    assert.equal(windowsPathToWsl('C:\\Users\\alice'), '/mnt/c/Users/alice');
    assert.equal(windowsPathToWsl('"D:\\Work\\User\\"'), '/mnt/d/Work/User');
    assert.equal(windowsPathToWsl('C:\\Users\\1', '/custom/mnt'), '/custom/mnt/c/Users/1');
    assert.equal(windowsPathToWsl('%USERPROFILE%'), null);
    assert.equal(windowsPathToWsl('/home/alice'), null);

    assert.equal(
      wslPathToWindowsPath('/home/wxy/project/context-loom', 'Ubuntu'),
      '\\\\wsl.localhost\\Ubuntu\\home\\wxy\\project\\context-loom',
    );
    assert.equal(wslPathToWindowsPath('/mnt/c/Users/alice/app', 'Ubuntu'), 'C:\\Users\\alice\\app');
    assert.equal(wslPathToWindowsPath('D:\\a\\context-loom', 'Ubuntu'), 'D:\\a\\context-loom');
    assert.equal(wslPathToWindowsPath('/home/wxy/project', undefined), null);

    assert.equal(
      wslPathToWindowsFileUrl('/home/wxy/my app/dist/extensions/pi.js', 'Ubuntu-24.04'),
      'file://wsl.localhost/Ubuntu-24.04/home/wxy/my%20app/dist/extensions/pi.js',
    );
    assert.equal(wslPathToWindowsFileUrl('/mnt/d/tools/pi.js', 'Ubuntu'), 'file:///D:/tools/pi.js');
    assert.equal(
      wslPathToWindowsFileUrl('D:\\my app\\dist\\extensions\\pi.js', 'Ubuntu'),
      'file:///D:/my%20app/dist/extensions/pi.js',
    );
  });
});

describe('wsl-bridge cross-environment detection', () => {
  it('returns unsupported with zero subprocess calls on macOS / non-WSL Linux', async () => {
    let calls = 0;
    const runCommand: CrossEnvCommandRunner = async () => {
      calls++;
      return null;
    };

    const mac = await detectCrossEnvIntegrations({
      platform: 'darwin',
      env: {},
      procVersion: '',
      runCommand,
    });
    assert.equal(mac.hostKind, 'other');
    assert.equal(mac.supported, false);
    assert.deepEqual(mac.environments, []);
    assert.equal(calls, 0);

    const linux = await detectCrossEnvIntegrations({
      platform: 'linux',
      env: {},
      procVersion: 'Linux 6.8.0-generic',
      runCommand,
    });
    assert.equal(linux.hostKind, 'other');
    assert.equal(linux.supported, false);
    assert.equal(calls, 0);
  });

  it('detects Windows host users and agents from WSL', async () => {
    const root = makeTempDir('loom-wsl-to-win-');
    try {
      const mntRoot = join(root, 'mnt');
      const winUser = join(mntRoot, 'c', 'Users', 'alice');
      const publicDir = join(mntRoot, 'c', 'Users', 'Public');
      const sandboxOffline = join(mntRoot, 'c', 'Users', 'CodexSandboxOffline');
      const sandboxOnline = join(mntRoot, 'c', 'Users', 'CodexSandboxOnline');
      const emptyOtherUser = join(mntRoot, 'c', 'Users', 'UnusedAccount');
      mkdirSync(winUser, { recursive: true });
      mkdirSync(publicDir, { recursive: true });
      mkdirSync(sandboxOffline, { recursive: true });
      mkdirSync(sandboxOnline, { recursive: true });
      mkdirSync(emptyOtherUser, { recursive: true });

      // Codex (installed, managed connected)
      const codexDir = join(winUser, '.codex');
      mkdirSync(codexDir, { recursive: true });
      const codexProxyUrl = buildTaggedProxyUrl(
        'http://127.0.0.1:18900',
        'codex',
        'https://chatgpt.com/backend-api/codex',
      );
      writeFileSync(
        join(codexDir, 'config.toml'),
        `openai_base_url = ${JSON.stringify(codexProxyUrl)}\n`,
        'utf8',
      );
      writeFileSync(
        join(codexDir, CODEX_MANAGED_STATE_FILENAME),
        JSON.stringify({
          version: 1,
          mode: 'openai-base-url',
          proxyUrl: codexProxyUrl,
          upstream: 'https://chatgpt.com/backend-api/codex',
          previousBaseUrl: null,
          previousResponsesWebsockets: null,
          previousResponsesWebsocketsV2: null,
          previousProviderSupportsWebsockets: null,
        }),
        'utf8',
      );

      // Antigravity (installed, not connected yet)
      const agyBrain = join(winUser, '.gemini', 'antigravity', 'brain');
      mkdirSync(agyBrain, { recursive: true });

      // Pi (installed)
      const piSessions = join(winUser, '.pi', 'agent', 'sessions');
      mkdirSync(piSessions, { recursive: true });

      const runCommand: CrossEnvCommandRunner = async (command) => {
        if (command === 'cmd.exe') {
          return {
            exitCode: 0,
            stdout: Buffer.from('C:\\Users\\alice\r\n', 'utf8'),
            stderr: Buffer.alloc(0),
          };
        }
        return null;
      };

      const result = await detectCrossEnvIntegrations({
        platform: 'linux',
        env: { WSL_DISTRO_NAME: 'Ubuntu' },
        mntRoot,
        extraRoots: {
          codex: [codexDir],
          antigravity: [agyBrain],
        },
        runCommand,
      });

      assert.equal(result.hostKind, 'wsl');
      assert.equal(result.hostDistro, 'Ubuntu');
      assert.equal(result.supported, true);
      assert.equal(result.environments.length, 1);

      const env = result.environments[0]!;
      assert.equal(env.id, 'windows:alice');
      assert.equal(env.kind, 'windows');
      assert.equal(env.homeDir, winUser);

      const byId = new Map(env.agents.map((a) => [a.id, a]));

      const codex = byId.get('codex')!;
      assert.equal(codex.installed, true);
      assert.equal(codex.canHistorySync, true);
      assert.equal(codex.historySyncEnabled, true);
      assert.equal(codex.canLiveConnect, true);
      assert.equal(codex.liveConnected, true);
      assert.equal(codex.liveConnectionKind, 'managed');

      const agy = byId.get('antigravity')!;
      assert.equal(agy.installed, true);
      assert.equal(agy.canHistorySync, true);
      assert.equal(agy.historySyncEnabled, true);
      assert.deepEqual(agy.existingSessionRoots, [agyBrain]);
      assert.equal(agy.canLiveConnect, true);
      assert.equal(agy.liveConnected, false);
      assert.equal(agy.liveConnectionKind, 'none');

      const pi = byId.get('pi')!;
      assert.equal(pi.installed, true);
      assert.equal(pi.canHistorySync, true);
      assert.equal(pi.historySyncEnabled, false);
      assert.equal(pi.canLiveConnect, true);
      assert.deepEqual(pi.sessionRoots, [piSessions]);

      const dsh = byId.get('dsh')!;
      assert.equal(dsh.installed, false);
      assert.equal(dsh.canHistorySync, false);

      const openclaw = byId.get('openclaw')!;
      assert.equal(openclaw.installed, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('detects WSL distros and agents from Windows with live capture disabled by default', async () => {
    const root = makeTempDir('loom-win-to-wsl-');
    try {
      const wslUncRoot = join(root, 'wsl');
      const wxyHome = join(wslUncRoot, 'Ubuntu', 'home', 'wxy');
      mkdirSync(join(wxyHome, '.codex', 'sessions'), { recursive: true });
      mkdirSync(join(wxyHome, '.dsh', 'sessions'), { recursive: true });
      mkdirSync(join(wxyHome, '.openclaw'), { recursive: true });

      const runCommand: CrossEnvCommandRunner = async (command, args) => {
        assert.equal(command, 'wsl.exe');
        assert.deepEqual(args, ['-l', '-q']);
        return {
          exitCode: 0,
          stdout: Buffer.from('Ubuntu\r\ndocker-desktop\r\n', 'utf16le'),
          stderr: Buffer.alloc(0),
        };
      };

      const peers = await detectPeerEnvironments({
        platform: 'win32',
        env: {},
        wslUncRoot,
        runCommand,
      });
      assert.equal(peers.length, 1);
      assert.equal(peers[0]?.id, 'wsl:Ubuntu:wxy');
      assert.equal(peers[0]?.distro, 'Ubuntu');

      const result = await detectCrossEnvIntegrations({
        platform: 'win32',
        env: {},
        wslUncRoot,
        extraRoots: {
          dsh: [join(wxyHome, '.dsh', 'sessions')],
        },
        runCommand,
      });

      assert.equal(result.hostKind, 'windows');
      assert.equal(result.supported, true);
      assert.equal(result.environments.length, 1);

      const byId = new Map(result.environments[0]!.agents.map((a) => [a.id, a]));
      const codex = byId.get('codex')!;
      assert.equal(codex.installed, true);
      assert.equal(codex.canHistorySync, true);
      assert.equal(codex.canLiveConnect, false);
      assert.match(codex.liveNote ?? '', /mirrored/i);

      const dsh = byId.get('dsh')!;
      assert.equal(dsh.installed, true);
      assert.equal(dsh.historySyncEnabled, true);
      assert.equal(dsh.canLiveConnect, false);

      const openclaw = byId.get('openclaw')!;
      assert.equal(openclaw.installed, true);
      assert.equal(openclaw.canHistorySync, true);
      assert.equal(openclaw.canLiveConnect, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('wsl-bridge WSL-to-Windows live integration toggles', () => {
  it('connects and disconnects Windows Codex without writing Linux paths to hooks.json', async () => {
    const root = makeTempDir('loom-wsl-live-codex-');
    try {
      const mntRoot = join(root, 'mnt');
      const winUser = join(mntRoot, 'c', 'Users', 'alice');
      const codexDir = join(winUser, '.codex');
      mkdirSync(codexDir, { recursive: true });
      writeFileSync(join(codexDir, 'config.toml'), 'model = "gpt-5.3-codex"\n', 'utf8');

      const runCommand: CrossEnvCommandRunner = async () => ({
        exitCode: 0,
        stdout: Buffer.from('C:\\Users\\alice\r\n', 'utf8'),
        stderr: Buffer.alloc(0),
      });

      const opts = {
        platform: 'linux' as const,
        env: { WSL_DISTRO_NAME: 'Ubuntu' },
        mntRoot,
        loomBaseUrl: 'http://127.0.0.1:18900',
        runCommand,
      };

      const connected = await toggleCrossEnvLiveIntegration(
        { environmentId: 'windows:alice', agent: 'codex', enabled: true },
        opts,
      );
      assert.equal(connected.agent.liveConnected, true);
      assert.equal(connected.agent.liveConnectionKind, 'managed');
      const configAfterConnect = readFileSync(join(codexDir, 'config.toml'), 'utf8');
      assert.match(configAfterConnect, /http:\/\/127\.0\.0\.1:18900\/proxy\/@codex\//u);
      assert.equal(existsSync(join(codexDir, CODEX_MANAGED_STATE_FILENAME)), true);
      assert.equal(
        existsSync(join(codexDir, 'hooks.json')),
        false,
        'Must not write WSL Linux paths into Windows hooks.json',
      );

      const disconnected = await toggleCrossEnvLiveIntegration(
        { environmentId: 'windows:alice', agent: 'codex', enabled: false },
        opts,
      );
      assert.equal(disconnected.agent.liveConnected, false);
      assert.equal(disconnected.agent.liveConnectionKind, 'none');
      assert.equal(existsSync(join(codexDir, CODEX_MANAGED_STATE_FILENAME)), false);
      const configAfterDisconnect = readFileSync(join(codexDir, 'config.toml'), 'utf8');
      assert.equal(configAfterDisconnect.trim(), 'model = "gpt-5.3-codex"');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('connects and disconnects Windows Antigravity managed hook plugin from WSL', async () => {
    const root = makeTempDir('loom-wsl-live-agy-');
    try {
      const mntRoot = join(root, 'mnt');
      const winUser = join(mntRoot, 'c', 'Users', 'alice');
      const agyBrain = join(winUser, '.gemini', 'antigravity', 'brain');
      mkdirSync(agyBrain, { recursive: true });

      const runCommand: CrossEnvCommandRunner = async () => ({
        exitCode: 0,
        stdout: Buffer.from('C:\\Users\\alice\r\n', 'utf8'),
        stderr: Buffer.alloc(0),
      });

      const opts = {
        platform: 'linux' as const,
        env: { WSL_DISTRO_NAME: 'Ubuntu' },
        mntRoot,
        runCommand,
      };

      const connected = await toggleCrossEnvLiveIntegration(
        { environmentId: 'windows:alice', agent: 'antigravity', enabled: true },
        opts,
      );
      assert.equal(connected.agent.liveConnected, true);
      assert.equal(connected.agent.liveConnectionKind, 'managed');
      const pluginDir = join(winUser, '.gemini', 'config', 'plugins', 'context-loom');
      assert.equal(existsSync(join(pluginDir, 'plugin.json')), true);
      assert.equal(existsSync(join(pluginDir, 'hook.mjs')), true);
      assert.equal(existsSync(join(pluginDir, '.context-loom-managed')), true);

      const disconnected = await toggleCrossEnvLiveIntegration(
        { environmentId: 'windows:alice', agent: 'antigravity', enabled: false },
        opts,
      );
      assert.equal(disconnected.agent.liveConnected, false);
      assert.equal(disconnected.agent.liveConnectionKind, 'none');
      assert.equal(existsSync(pluginDir), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses Windows-to-WSL live toggles and history-only agents with clear errors', async () => {
    const root = makeTempDir('loom-wsl-live-errors-');
    try {
      const wslUncRoot = join(root, 'wsl');
      const wxyHome = join(wslUncRoot, 'Ubuntu', 'home', 'wxy');
      mkdirSync(join(wxyHome, '.codex'), { recursive: true });

      await assert.rejects(
        () =>
          toggleCrossEnvLiveIntegration(
            { environmentId: 'wsl:Ubuntu:wxy', agent: 'codex', enabled: true },
            {
              platform: 'win32',
              env: {},
              wslUncRoot,
              runCommand: async () => ({
                exitCode: 0,
                stdout: Buffer.from('Ubuntu\r\n', 'utf16le'),
                stderr: Buffer.alloc(0),
              }),
            },
          ),
        (err: unknown) =>
          err instanceof AgentToggleError &&
          err.statusCode === 400 &&
          /mirrored/i.test(err.message),
      );

      const mntRoot = join(root, 'mnt');
      const winUser = join(mntRoot, 'c', 'Users', 'alice');
      mkdirSync(join(winUser, '.dsh', 'sessions'), { recursive: true });
      await assert.rejects(
        () =>
          toggleCrossEnvLiveIntegration(
            { environmentId: 'windows:alice', agent: 'dsh', enabled: true },
            {
              platform: 'linux',
              env: { WSL_DISTRO_NAME: 'Ubuntu' },
              mntRoot,
              runCommand: async () => ({
                exitCode: 0,
                stdout: Buffer.from('C:\\Users\\alice\r\n', 'utf8'),
                stderr: Buffer.alloc(0),
              }),
            },
          ),
        (err: unknown) =>
          err instanceof AgentToggleError &&
          err.statusCode === 400 &&
          /History Sync/i.test(err.message),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('connects and disconnects Windows Pi and OpenClaw live plugins from WSL', async () => {
    const root = makeTempDir('loom-wsl-live-pi-openclaw-');
    try {
      const mntRoot = join(root, 'mnt');
      const winUser = join(mntRoot, 'c', 'Users', 'alice');
      const piAgentDir = join(winUser, '.pi', 'agent');
      const openclawDir = join(winUser, '.openclaw');
      mkdirSync(join(piAgentDir, 'sessions'), { recursive: true });
      mkdirSync(openclawDir, { recursive: true });
      writeFileSync(
        join(openclawDir, 'openclaw.json'),
        JSON.stringify(
          { theme: 'dark', plugins: { load: { paths: ['C:\\custom\\plugin'] } } },
          null,
          2,
        ),
        'utf8',
      );

      const runCommand: CrossEnvCommandRunner = async () => ({
        exitCode: 0,
        stdout: Buffer.from('C:\\Users\\alice\r\n', 'utf8'),
        stderr: Buffer.alloc(0),
      });

      const fakeProjectRoot = join(root, 'project-loom');
      mkdirSync(join(fakeProjectRoot, 'dist', 'extensions'), { recursive: true });
      writeFileSync(
        join(fakeProjectRoot, 'dist', 'extensions', 'pi.js'),
        'export default {};\n',
        'utf8',
      );

      const opts = {
        platform: 'linux' as const,
        env: { WSL_DISTRO_NAME: 'Ubuntu' },
        mntRoot,
        projectRootDir: fakeProjectRoot,
        loomBaseUrl: 'http://127.0.0.1:18900',
        runCommand,
      };

      // 1. Connect Windows Pi -> writes managed shim referencing file://wsl.localhost/Ubuntu/...
      const piConnected = await toggleCrossEnvLiveIntegration(
        { environmentId: 'windows:alice', agent: 'pi', enabled: true },
        opts,
      );
      assert.equal(piConnected.agent.liveConnected, true);
      assert.equal(piConnected.agent.liveConnectionKind, 'managed');
      const shimPath = join(piAgentDir, 'extensions', 'context-loom.ts');
      const shimContent = readFileSync(shimPath, 'utf8');
      const expectedPiUrl = wslPathToWindowsFileUrl(
        join(fakeProjectRoot, 'dist', 'extensions', 'pi.js'),
        'Ubuntu',
        mntRoot,
      );
      assert.ok(expectedPiUrl);
      assert.match(shimContent, /^\/\/ Managed by Context Loom\n/u);
      assert.ok(shimContent.includes(JSON.stringify(expectedPiUrl)));
      assert.match(shimContent, /dist\/extensions\/pi\.js/u);

      const piDisconnected = await toggleCrossEnvLiveIntegration(
        { environmentId: 'windows:alice', agent: 'pi', enabled: false },
        opts,
      );
      assert.equal(piDisconnected.agent.liveConnected, false);
      assert.equal(existsSync(shimPath), false);

      // 2. Connect Windows OpenClaw -> writes \\wsl.localhost\Ubuntu\... path & autoStart: false
      const ocConnected = await toggleCrossEnvLiveIntegration(
        { environmentId: 'windows:alice', agent: 'openclaw', enabled: true },
        opts,
      );
      assert.equal(ocConnected.agent.liveConnected, true);
      assert.equal(ocConnected.agent.liveConnectionKind, 'managed');
      const ocConfigAfter = JSON.parse(
        readFileSync(join(openclawDir, 'openclaw.json'), 'utf8'),
      ) as {
        theme: string;
        plugins: {
          load: { paths: string[] };
          entries: Record<
            string,
            { enabled: boolean; config: { baseUrl: string; autoStart: boolean } }
          >;
        };
      };
      assert.equal(ocConfigAfter.theme, 'dark');
      const expectedUnc = wslPathToWindowsPath(fakeProjectRoot, 'Ubuntu', mntRoot);
      assert.ok(expectedUnc && ocConfigAfter.plugins.load.paths.includes(expectedUnc));
      assert.ok(ocConfigAfter.plugins.load.paths.includes('C:\\custom\\plugin'));
      assert.equal(ocConfigAfter.plugins.entries['context-loom']?.enabled, true);
      assert.equal(
        ocConfigAfter.plugins.entries['context-loom']?.config.baseUrl,
        'http://127.0.0.1:18900',
      );
      assert.equal(ocConfigAfter.plugins.entries['context-loom']?.config.autoStart, false);

      const ocDisconnected = await toggleCrossEnvLiveIntegration(
        { environmentId: 'windows:alice', agent: 'openclaw', enabled: false },
        opts,
      );
      assert.equal(ocDisconnected.agent.liveConnected, false);
      const ocConfigRestored = JSON.parse(
        readFileSync(join(openclawDir, 'openclaw.json'), 'utf8'),
      ) as {
        theme: string;
        plugins?: { load?: { paths?: string[] }; entries?: Record<string, unknown> };
      };
      assert.equal(ocConfigRestored.theme, 'dark');
      assert.deepEqual(ocConfigRestored.plugins?.load?.paths, ['C:\\custom\\plugin']);
      assert.equal(ocConfigRestored.plugins?.entries, undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('detects external loopback proxy in Windows Codex config.toml and blocks overwrite while keeping remote relays connectable', async () => {
    const root = makeTempDir('loom-wsl-ext-proxy-');
    try {
      const mntRoot = join(root, 'mnt');
      const winUser = join(mntRoot, 'c', 'Users', 'alice');
      const codexDir = join(winUser, '.codex');
      mkdirSync(codexDir, { recursive: true });

      const runCommand: CrossEnvCommandRunner = async () => ({
        exitCode: 0,
        stdout: Buffer.from('C:\\Users\\alice\r\n', 'utf8'),
        stderr: Buffer.alloc(0),
      });

      const opts = {
        platform: 'linux' as const,
        env: { WSL_DISTRO_NAME: 'Ubuntu' },
        mntRoot,
        loomBaseUrl: 'http://127.0.0.1:18900',
        runCommand,
      };

      // Case 1: Another local loopback proxy owns config.toml -> refuse overwrite (409).
      const externalProxyToml = 'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"\n';
      writeFileSync(join(codexDir, 'config.toml'), externalProxyToml, 'utf8');

      const detected = await detectCrossEnvIntegrations(opts);
      const codexBlocked = detected.environments[0]?.agents.find((a) => a.id === 'codex');
      assert.equal(codexBlocked?.canLiveConnect, false);
      assert.equal(codexBlocked?.canHistorySync, true);
      assert.equal(codexBlocked?.externalProxy?.host, '127.0.0.1:3425');

      await assert.rejects(
        () =>
          toggleCrossEnvLiveIntegration(
            { environmentId: 'windows:alice', agent: 'codex', enabled: true },
            opts,
          ),
        (err: unknown) =>
          err instanceof AgentToggleError &&
          err.statusCode === 409 &&
          /127\.0\.0\.1:3425/u.test(err.message),
      );
      assert.equal(readFileSync(join(codexDir, 'config.toml'), 'utf8'), externalProxyToml);

      // Case 2: Remote/LAN upstream (no local loopback proxy) -> connects cleanly as normal.
      writeFileSync(
        join(codexDir, 'config.toml'),
        'openai_base_url = "http://10.159.235.203:8317/v1"\n',
        'utf8',
      );
      const detectedRemote = await detectCrossEnvIntegrations(opts);
      const codexAllowed = detectedRemote.environments[0]?.agents.find((a) => a.id === 'codex');
      assert.equal(codexAllowed?.canLiveConnect, true);
      assert.equal(codexAllowed?.externalProxy, undefined);

      const connected = await toggleCrossEnvLiveIntegration(
        { environmentId: 'windows:alice', agent: 'codex', enabled: true },
        opts,
      );
      assert.equal(connected.agent.liveConnected, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
