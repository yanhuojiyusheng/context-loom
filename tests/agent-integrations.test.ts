import './isolate-pi.ts';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import test from 'node:test';
import {
  type AgentDetectionOptions,
  type AgentIntegrationStatus,
  AgentToggleError,
  detectAgentIntegrations,
  detectDshIntegration,
  detectHermesIntegration,
  detectOpenCodeIntegration,
  detectPiIntegration,
  findExecutableOnPath,
  isHermesPluginEnabledInConfig,
  toggleAgentIntegration,
} from '../src/agent-integrations.ts';
import { createLoomServer } from '../src/server.ts';

function makeTempDir(prefix = 'loom-agents-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createFakeExecutable(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const fileName = process.platform === 'win32' ? `${name}.cmd` : name;
  const fullPath = join(dir, fileName);
  writeFileSync(fullPath, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n');
  if (process.platform !== 'win32') chmodSync(fullPath, 0o755);
  return fullPath;
}

function writeDshProfilePkg(
  dshHome: string,
  profile: string,
  pkg: Record<string, unknown>,
): string {
  const dir = join(dshHome, 'profiles', profile);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  return dir;
}

async function listen(server: ReturnType<typeof createLoomServer>): Promise<string> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => resolvePromise());
  });
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

test('findExecutableOnPath skips non-executable POSIX files and resolves Windows PATHEXT', () => {
  const root = makeTempDir();
  try {
    const binA = join(root, 'bin-a');
    const binB = join(root, 'bin-b');
    mkdirSync(binA, { recursive: true });
    mkdirSync(binB, { recursive: true });

    if (process.platform !== 'win32') {
      const nonExec = join(binA, 'demo-cli');
      writeFileSync(nonExec, '#!/bin/sh\n');
      chmodSync(nonExec, 0o644);
      const execFile = join(binB, 'demo-cli');
      writeFileSync(execFile, '#!/bin/sh\n');
      chmodSync(execFile, 0o755);

      const found = findExecutableOnPath(
        'demo-cli',
        { PATH: `${binA}${delimiter}${binB}` },
        'linux',
      );
      assert.equal(found, execFile);
    }

    const winDir = join(root, 'win-bin');
    mkdirSync(winDir, { recursive: true });
    const winCmd = join(winDir, 'dsh.cmd');
    writeFileSync(winCmd, '@echo off\r\n');
    const foundWin = findExecutableOnPath(
      'dsh',
      { PATH: `"${winDir}"`, PATHEXT: '.EXE;.CMD' },
      'win32',
    );
    assert.equal(foundWin, winCmd);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('detectPiIntegration distinguishes not-installed, managed shim, pi-package, and unmanaged file', () => {
  const root = makeTempDir();
  try {
    const piDir = join(root, 'pi-agent');
    const emptyBin = join(root, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });

    // 1. Not installed
    const absent = detectPiIntegration({ env: { PATH: emptyBin }, piAgentDir: piDir });
    assert.equal(absent.installed, false);
    assert.equal(absent.connected, false);
    assert.equal(absent.connectionKind, 'none');
    assert.equal(absent.canToggle, false);

    // 2. Installed via PATH binary only
    const binDir = join(root, 'bin');
    const piBin = createFakeExecutable(binDir, 'pi');
    const cliOnly = detectPiIntegration({ env: { PATH: binDir }, piAgentDir: piDir });
    assert.equal(cliOnly.installed, true);
    assert.equal(cliOnly.binaryPath, piBin);
    assert.equal(cliOnly.configDirExists, false);
    assert.equal(cliOnly.connected, false);
    assert.equal(cliOnly.canToggle, true);

    // 3. Connected via Pi settings.json packages
    mkdirSync(piDir, { recursive: true });
    writeFileSync(join(piDir, 'settings.json'), JSON.stringify({ packages: ['npm:context-loom'] }));
    const viaPkg = detectPiIntegration({ env: { PATH: binDir }, piAgentDir: piDir });
    assert.equal(viaPkg.connected, true);
    assert.equal(viaPkg.connectionKind, 'pi-package');
    assert.equal(viaPkg.canToggle, false);

    // 4. Connected via managed shim (takes precedence if present)
    const extDir = join(piDir, 'extensions');
    mkdirSync(extDir, { recursive: true });
    const shimPath = join(extDir, 'context-loom.ts');
    writeFileSync(
      shimPath,
      '// Managed by Context Loom\nexport { default } from "file:///x.js";\n',
    );
    const viaShim = detectPiIntegration({ env: { PATH: binDir }, piAgentDir: piDir });
    assert.equal(viaShim.connected, true);
    assert.equal(viaShim.connectionKind, 'managed-shim');
    assert.equal(viaShim.canToggle, true);

    // 5. Unmanaged extension file
    writeFileSync(shimPath, '// Custom user extension\nexport default function () {}\n');
    const unmanaged = detectPiIntegration({ env: { PATH: binDir }, piAgentDir: piDir });
    assert.equal(unmanaged.connected, true);
    assert.equal(unmanaged.connectionKind, 'unmanaged-file');
    assert.equal(unmanaged.canToggle, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('detectDshIntegration reports profiles, bundle connection state, and CLI availability', () => {
  const root = makeTempDir();
  try {
    const emptyBin = join(root, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    const dshHome = join(root, '.dsh');

    // 1. Not installed
    const absent = detectDshIntegration({ env: { PATH: emptyBin }, dshHomeDir: dshHome });
    assert.equal(absent.installed, false);
    assert.equal(absent.connected, false);
    assert.equal(absent.canToggle, false);
    assert.deepEqual(absent.profiles, []);

    // 2. Data dir only (no dsh CLI on PATH)
    // Also create hoisted node_modules and an empty helper folder under profiles/ to verify they are skipped.
    mkdirSync(join(dshHome, 'profiles', 'node_modules', '.pnpm'), { recursive: true });
    mkdirSync(join(dshHome, 'profiles', 'empty-temp'), { recursive: true });
    writeDshProfilePkg(dshHome, 'desktop', {
      dependencies: { 'context-loom': '^0.1.5' },
      dsh: { profile: { bundles: [] } },
    });
    writeDshProfilePkg(dshHome, 'work', {
      dependencies: { 'context-loom': 'link:/tmp/context-loom' },
      dsh: { profile: { bundles: ['context-loom'] } },
    });
    const noCli = detectDshIntegration({ env: { PATH: emptyBin }, dshHomeDir: dshHome });
    assert.equal(noCli.installed, true);
    assert.equal(noCli.binaryPath, null);
    assert.equal(noCli.canToggle, false);
    assert.equal(noCli.connected, true);
    assert.equal(noCli.connectionKind, 'dsh-bundle');
    assert.deepEqual(
      noCli.profiles?.map((p) => p.name),
      ['web', 'work', 'desktop'],
    );
    assert.equal(noCli.profiles?.[0]?.initialized, false);
    assert.equal(noCli.profiles?.[1]?.connected, true);
    assert.equal(noCli.profiles?.[2]?.desktopManaged, true);
    assert.equal(noCli.profiles?.[2]?.connected, false);
    assert.equal(noCli.profiles?.[2]?.installedDependency, true);

    // 3. With dsh binary on PATH
    const binDir = join(root, 'bin');
    const dshBin = createFakeExecutable(binDir, 'dsh');
    const withCli = detectDshIntegration({ env: { PATH: binDir }, dshHomeDir: dshHome });
    assert.equal(withCli.binaryPath, dshBin);
    assert.equal(withCli.canToggle, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('toggleAgentIntegration connects/disconnects Pi managed shim and protects unmanaged or pi-package installs', async () => {
  const root = makeTempDir();
  try {
    const binDir = join(root, 'bin');
    createFakeExecutable(binDir, 'pi');
    const piDir = join(root, 'pi-agent');
    const fakeExtension = join(root, 'pi-ext.js');
    writeFileSync(fakeExtension, 'export default function () {}\n');

    const options: AgentDetectionOptions = {
      env: { PATH: binDir },
      piAgentDir: piDir,
      extensionFile: fakeExtension,
    };

    const connected = await toggleAgentIntegration({ agent: 'pi', enabled: true }, options);
    assert.equal(connected.agent.connected, true);
    assert.equal(connected.agent.connectionKind, 'managed-shim');
    const shimPath = join(piDir, 'extensions', 'context-loom.ts');
    assert.equal(existsSync(shimPath), true);
    assert.match(readFileSync(shimPath, 'utf8'), /^\/\/ Managed by Context Loom/u);

    const disconnected = await toggleAgentIntegration({ agent: 'pi', enabled: false }, options);
    assert.equal(disconnected.agent.connected, false);
    assert.equal(disconnected.agent.connectionKind, 'none');
    assert.equal(existsSync(shimPath), false);

    // Refuse removing pi-package install
    writeFileSync(join(piDir, 'settings.json'), JSON.stringify({ packages: ['npm:context-loom'] }));
    await assert.rejects(
      () => toggleAgentIntegration({ agent: 'pi', enabled: false }, options),
      (err: unknown) => err instanceof AgentToggleError && err.statusCode === 409,
    );

    // Refuse overwriting unmanaged file
    writeFileSync(shimPath, '// Manual script\n');
    await assert.rejects(
      () => toggleAgentIntegration({ agent: 'pi', enabled: true }, options),
      (err: unknown) => err instanceof AgentToggleError && err.statusCode === 409,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('toggleAgentIntegration runs dsh plugin add/remove and validates profiles & errors', async () => {
  const root = makeTempDir();
  try {
    const binDir = join(root, 'bin');
    const dshBin = createFakeExecutable(binDir, 'dsh');
    const dshHome = join(root, '.dsh');
    const fakePkgRoot = join(root, 'loom-pkg');
    mkdirSync(fakePkgRoot, { recursive: true });

    const invocations: Array<{ binaryPath: string; args: string[]; dshHome: string | undefined }> =
      [];
    const options: AgentDetectionOptions = {
      env: { PATH: binDir },
      dshHomeDir: dshHome,
      projectRootDir: fakePkgRoot,
      runCommand: async (binaryPath, args, env) => {
        invocations.push({ binaryPath, args, dshHome: env.DSH_HOME });
        const profileIdx = args.indexOf('--profile');
        const profile = profileIdx >= 0 ? (args[profileIdx + 1] ?? 'web') : 'web';
        if (args.includes('add')) {
          writeDshProfilePkg(dshHome, profile, {
            dependencies: { 'context-loom': `link:${resolve(fakePkgRoot)}` },
            dsh: { profile: { bundles: ['context-loom'] } },
          });
        } else if (args.includes('remove')) {
          writeDshProfilePkg(dshHome, profile, {
            dependencies: {},
            dsh: { profile: { bundles: [] } },
          });
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      },
    };

    // Connect web profile
    const added = await toggleAgentIntegration(
      { agent: 'dsh', enabled: true, profile: 'web' },
      options,
    );
    assert.equal(added.agent.connected, true);
    assert.equal(added.agent.profiles?.find((p) => p.name === 'web')?.connected, true);
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0]?.binaryPath, dshBin);
    assert.deepEqual(invocations[0]?.args, [
      'plugin',
      '--profile',
      'web',
      'add',
      `link:${resolve(fakePkgRoot)}`,
    ]);
    assert.equal(invocations[0]?.dshHome, dshHome);

    // Disconnect web profile
    const removed = await toggleAgentIntegration(
      { agent: 'dsh', enabled: false, profile: 'web' },
      options,
    );
    assert.equal(removed.agent.connected, false);
    assert.deepEqual(invocations[1]?.args, [
      'plugin',
      '--profile',
      'web',
      'remove',
      'context-loom',
    ]);

    // Invalid or reserved profile names rejected before invoking CLI
    await assert.rejects(
      () => toggleAgentIntegration({ agent: 'dsh', enabled: true, profile: '../evil' }, options),
      (err: unknown) => err instanceof AgentToggleError && err.statusCode === 400,
    );
    await assert.rejects(
      () =>
        toggleAgentIntegration({ agent: 'dsh', enabled: true, profile: 'node_modules' }, options),
      (err: unknown) => err instanceof AgentToggleError && err.statusCode === 400,
    );

    // Uninitialized desktop profile rejected cleanly
    await assert.rejects(
      () => toggleAgentIntegration({ agent: 'dsh', enabled: true, profile: 'desktop' }, options),
      (err: unknown) => err instanceof AgentToggleError && err.statusCode === 400,
    );

    // Propagate non-zero exit code with stderr details
    await assert.rejects(
      () =>
        toggleAgentIntegration(
          { agent: 'dsh', enabled: true, profile: 'web' },
          {
            ...options,
            runCommand: async () => ({
              exitCode: 2,
              stdout: '',
              stderr: 'boom: lock held by desktop',
            }),
          },
        ),
      (err: unknown) =>
        err instanceof AgentToggleError &&
        err.statusCode === 500 &&
        /lock held by desktop/.test(err.message),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP /api/agents and /api/agents/toggle expose detection, toggling, validation, and origin checks', async () => {
  const root = makeTempDir();
  const dataDir = join(root, 'data');
  const binDir = join(root, 'bin');
  createFakeExecutable(binDir, 'pi');
  createFakeExecutable(binDir, 'dsh');
  const piDir = join(root, 'pi-agent');
  const dshHome = join(root, '.dsh');
  const fakeExtension = join(root, 'pi-ext.js');
  writeFileSync(fakeExtension, 'export default function () {}\n');

  const hermesHome = join(root, '.hermes');
  createFakeExecutable(binDir, 'hermes');
  const hermesSrcDir = join(root, 'extensions', 'hermes');
  mkdirSync(hermesSrcDir, { recursive: true });
  for (const name of ['plugin.yaml', '__init__.py', '_client.py', '_state.py', 'README.md']) {
    writeFileSync(join(hermesSrcDir, name), `# ${name}\n`, 'utf8');
  }
  const opencodeConfig = join(root, 'opencode-config');
  const opencodeData = join(root, 'opencode-data');
  createFakeExecutable(binDir, 'opencode');
  const opencodeExtFile = join(root, 'extensions', 'opencode.js');
  writeFileSync(opencodeExtFile, 'export default { id: "context-loom", setup() {} };\n', 'utf8');

  const agentDetection: AgentDetectionOptions = {
    env: { PATH: binDir },
    piAgentDir: piDir,
    dshHomeDir: dshHome,
    hermesHomeDir: hermesHome,
    opencodeConfigDir: opencodeConfig,
    opencodeDataDir: opencodeData,
    extensionFile: fakeExtension,
    opencodeExtensionFile: opencodeExtFile,
    projectRootDir: root,
    runCommand: async (bin, args) => {
      if (bin.includes('hermes')) {
        const enabling = args.includes('enable');
        mkdirSync(hermesHome, { recursive: true });
        writeFileSync(
          join(hermesHome, 'config.yaml'),
          enabling ? 'plugins:\n  enabled:\n    - context-loom\n' : 'plugins:\n  enabled: []\n',
          'utf8',
        );
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      const profile = args[args.indexOf('--profile') + 1] ?? 'web';
      const adding = args.includes('add');
      writeDshProfilePkg(dshHome, profile, {
        dependencies: adding ? { 'context-loom': `link:${root}` } : {},
        dsh: { profile: { bundles: adding ? ['context-loom'] : [] } },
      });
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };

  assert.equal(detectAgentIntegrations(agentDetection).length, 4);

  const loom = createLoomServer({ dataDir, piRoots: [], agentDetection });
  try {
    await loom.ready();
    const base = await listen(loom);

    // 1. GET /api/agents
    const getRes = await fetch(`${base}/api/agents`);
    assert.equal(getRes.status, 200);
    const initial = (await getRes.json()) as {
      agents: AgentIntegrationStatus[];
      detectedAt: string;
    };
    assert.equal(initial.agents.length, 4);
    assert.equal(initial.agents[0]?.id, 'pi');
    assert.equal(initial.agents[0]?.installed, true);
    assert.equal(initial.agents[0]?.connected, false);
    assert.equal(initial.agents[1]?.id, 'dsh');
    assert.equal(initial.agents[1]?.installed, true);
    assert.equal(initial.agents[1]?.connected, false);
    assert.equal(initial.agents[2]?.id, 'hermes');
    assert.equal(initial.agents[2]?.installed, true);
    assert.equal(initial.agents[2]?.connected, false);
    assert.equal(initial.agents[3]?.id, 'opencode');
    assert.equal(initial.agents[3]?.installed, true);
    assert.equal(initial.agents[3]?.connected, false);
    assert.ok(initial.detectedAt);

    // 2. POST /api/agents/toggle for Pi connect & disconnect
    const piOnRes = await fetch(`${base}/api/agents/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'pi', enabled: true }),
    });
    assert.equal(piOnRes.status, 200);
    const piOn = (await piOnRes.json()) as {
      agent: AgentIntegrationStatus;
      agents: AgentIntegrationStatus[];
      message: string;
    };
    assert.equal(piOn.agent.connected, true);
    assert.equal(piOn.agent.connectionKind, 'managed-shim');
    assert.equal(piOn.agents.find((a) => a.id === 'pi')?.connected, true);

    const piOffRes = await fetch(`${base}/api/agents/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'pi', enabled: false }),
    });
    assert.equal(piOffRes.status, 200);
    const piOff = (await piOffRes.json()) as { agent: AgentIntegrationStatus };
    assert.equal(piOff.agent.connected, false);

    // 3. POST /api/agents/toggle for DSH web profile
    const dshOnRes = await fetch(`${base}/api/agents/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'dsh', enabled: true, profile: 'web' }),
    });
    assert.equal(dshOnRes.status, 200);
    const dshOn = (await dshOnRes.json()) as { agent: AgentIntegrationStatus };
    assert.equal(dshOn.agent.connected, true);
    assert.equal(dshOn.agent.profiles?.find((p) => p.name === 'web')?.connected, true);

    // 3b. POST /api/agents/toggle for Hermes connect & disconnect
    const hermesOnRes = await fetch(`${base}/api/agents/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'hermes', enabled: true }),
    });
    assert.equal(hermesOnRes.status, 200);
    const hermesOn = (await hermesOnRes.json()) as { agent: AgentIntegrationStatus };
    assert.equal(hermesOn.agent.connected, true);
    assert.equal(hermesOn.agent.connectionKind, 'hermes-plugin');
    assert.equal(existsSync(join(hermesHome, 'plugins', 'context-loom', 'plugin.yaml')), true);
    assert.equal(
      existsSync(join(hermesHome, 'plugins', 'context-loom', '.context-loom-managed')),
      true,
    );

    const hermesOffRes = await fetch(`${base}/api/agents/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'hermes', enabled: false }),
    });
    assert.equal(hermesOffRes.status, 200);
    const hermesOff = (await hermesOffRes.json()) as { agent: AgentIntegrationStatus };
    assert.equal(hermesOff.agent.connected, false);
    assert.equal(existsSync(join(hermesHome, 'plugins', 'context-loom')), false);

    // 3c. POST /api/agents/toggle for OpenCode managed shim connect & disconnect
    const ocOnRes = await fetch(`${base}/api/agents/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'opencode', enabled: true }),
    });
    assert.equal(ocOnRes.status, 200);
    const ocOn = (await ocOnRes.json()) as { agent: AgentIntegrationStatus };
    assert.equal(ocOn.agent.connected, true);
    assert.equal(ocOn.agent.connectionKind, 'managed-shim');
    assert.equal(existsSync(join(opencodeConfig, 'plugins', 'context-loom.js')), true);

    const ocOffRes = await fetch(`${base}/api/agents/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'opencode', enabled: false }),
    });
    assert.equal(ocOffRes.status, 200);
    const ocOff = (await ocOffRes.json()) as { agent: AgentIntegrationStatus };
    assert.equal(ocOff.agent.connected, false);
    assert.equal(existsSync(join(opencodeConfig, 'plugins', 'context-loom.js')), false);

    // 4. Validation, method, and origin checks
    const badAgentRes = await fetch(`${base}/api/agents/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'other', enabled: true }),
    });
    assert.equal(badAgentRes.status, 400);

    const badMethodRes = await fetch(`${base}/api/agents/toggle`);
    assert.equal(badMethodRes.status, 405);

    const crossOriginRes = await fetch(`${base}/api/agents/toggle`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example',
      },
      body: JSON.stringify({ agent: 'pi', enabled: true }),
    });
    assert.equal(crossOriginRes.status, 403);
  } finally {
    loom.closeAllConnections();
    await new Promise<void>((resolvePromise) => loom.close(() => resolvePromise()));
    await loom.shutdown(5000);
    rmSync(root, { recursive: true, force: true });
  }
});

test('detectHermesIntegration and toggleAgentIntegration protect unmanaged Marketplace installs', async () => {
  assert.equal(isHermesPluginEnabledInConfig('plugins:\n  enabled:\n    - context-loom\n'), true);
  assert.equal(isHermesPluginEnabledInConfig('plugins:\n  enabled: [foo, "context-loom"]\n'), true);
  assert.equal(
    isHermesPluginEnabledInConfig(
      'plugins:\n  enabled:\n    - context-loom\n  disabled:\n    - context-loom\n',
    ),
    false,
  );
  // Nested keys named `enabled` under plugins.entries must not shadow or clear top-level plugins.enabled.
  assert.equal(
    isHermesPluginEnabledInConfig(
      [
        'plugins:',
        '  enabled:',
        '  - context-loom',
        '  entries:',
        '    other-plugin:',
        '      enabled: []',
        '',
      ].join('\n'),
    ),
    true,
  );
  assert.equal(
    isHermesPluginEnabledInConfig(
      [
        'plugins:',
        '  entries:',
        '    other-plugin:',
        '      enabled: []',
        '  enabled:',
        '    - context-loom',
        '',
      ].join('\n'),
    ),
    true,
  );
  assert.equal(
    isHermesPluginEnabledInConfig(
      [
        'plugins:',
        '  entries:',
        '    other-plugin:',
        '      enabled:',
        '        - context-loom',
        '',
      ].join('\n'),
    ),
    false,
  );

  const root = makeTempDir('loom-hermes-int-');
  try {
    const emptyBin = join(root, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    const hermesHome = join(root, '.hermes');

    const absent = detectHermesIntegration({ env: { PATH: emptyBin }, hermesHomeDir: hermesHome });
    assert.equal(absent.installed, false);
    assert.equal(absent.canToggle, false);

    // Simulate a Marketplace/manual plugin install (no .context-loom-managed marker).
    const pluginDir = join(hermesHome, 'plugins', 'context-loom');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, 'plugin.yaml'), 'name: context-loom\nversion: "0.1.6"\n');
    writeFileSync(join(hermesHome, 'config.yaml'), 'plugins:\n  enabled:\n    - context-loom\n');

    const binDir = join(root, 'bin');
    createFakeExecutable(binDir, 'hermes');
    const detected = detectHermesIntegration({ env: { PATH: binDir }, hermesHomeDir: hermesHome });
    assert.equal(detected.installed, true);
    assert.equal(detected.connected, true);
    assert.equal(detected.connectionKind, 'hermes-plugin');
    assert.match(detected.note ?? '', /Marketplace/u);

    // Disconnecting disables via CLI without deleting the unmanaged directory.
    const calls: string[][] = [];
    const disconnected = await toggleAgentIntegration(
      { agent: 'hermes', enabled: false },
      {
        env: { PATH: binDir },
        hermesHomeDir: hermesHome,
        runCommand: async (_bin, args) => {
          calls.push(args);
          writeFileSync(join(hermesHome, 'config.yaml'), 'plugins:\n  enabled: []\n');
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    );
    assert.deepEqual(calls, [['plugins', 'disable', 'context-loom']]);
    assert.equal(disconnected.agent.connected, false);
    assert.equal(
      existsSync(join(pluginDir, 'plugin.yaml')),
      true,
      'Unmanaged Hermes plugin directory must not be deleted on disconnect',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('detectOpenCodeIntegration and toggleAgentIntegration protect opencode.jsonc and unmanaged files', async () => {
  const root = makeTempDir('loom-opencode-int-');
  try {
    const emptyBin = join(root, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    const configDir = join(root, 'config');
    const dataDir = join(root, 'data');

    const absent = detectOpenCodeIntegration({
      env: { PATH: emptyBin },
      opencodeConfigDir: configDir,
      opencodeDataDir: dataDir,
    });
    assert.equal(absent.installed, false);
    assert.equal(absent.canToggle, false);

    // Detect opencode.jsonc plugin entry (with comments and trailing comma) and refuse clobbering it.
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, 'opencode.jsonc'),
      `{\n  // User-configured plugin\n  "plugins": ["context-loom@0.1.7",],\n}\n`,
      'utf8',
    );
    const configured = detectOpenCodeIntegration({
      env: { PATH: emptyBin },
      opencodeConfigDir: configDir,
      opencodeDataDir: dataDir,
    });
    assert.equal(configured.installed, true);
    assert.equal(configured.connected, true);
    assert.equal(configured.connectionKind, 'opencode-plugin');
    assert.equal(configured.canToggle, false);

    await assert.rejects(
      () =>
        toggleAgentIntegration(
          { agent: 'opencode', enabled: false },
          { env: { PATH: emptyBin }, opencodeConfigDir: configDir, opencodeDataDir: dataDir },
        ),
      (error: unknown) => error instanceof AgentToggleError && error.statusCode === 409,
    );

    // Disabled entry (`-context-loom`) should not count as connected.
    writeFileSync(
      join(configDir, 'opencode.jsonc'),
      `{ "plugins": ["context-loom", "-context-loom"] }\n`,
      'utf8',
    );
    const disabled = detectOpenCodeIntegration({
      env: { PATH: emptyBin },
      opencodeConfigDir: configDir,
      opencodeDataDir: dataDir,
    });
    assert.equal(disabled.connected, false);
    assert.equal(disabled.canToggle, true);

    // Unmanaged plugins/context-loom.js must never be overwritten or deleted.
    mkdirSync(join(configDir, 'plugins'), { recursive: true });
    writeFileSync(join(configDir, 'plugins', 'context-loom.js'), '// custom user code\n', 'utf8');
    const unmanaged = detectOpenCodeIntegration({
      env: { PATH: emptyBin },
      opencodeConfigDir: configDir,
      opencodeDataDir: dataDir,
    });
    assert.equal(unmanaged.connected, true);
    assert.equal(unmanaged.connectionKind, 'unmanaged-file');
    assert.equal(unmanaged.canToggle, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
