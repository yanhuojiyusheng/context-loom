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
  detectAntigravityIntegration,
  detectCodexIntegration,
  detectDshIntegration,
  detectHermesIntegration,
  detectOpenClawIntegration,
  detectOpenCodeIntegration,
  detectPiIntegration,
  findExecutableOnPath,
  isHermesPluginEnabledInConfig,
  toggleAgentIntegration,
} from '../src/agent-integrations.ts';
import {
  CODEX_HOOK_STATUS_MESSAGE,
  hasManagedCodexSessionStartHook,
  parseCodexConfigRouting,
} from '../src/codex-config.ts';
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
  const codexHome = join(root, '.codex');
  createFakeExecutable(binDir, 'codex');

  const agentDetection: AgentDetectionOptions = {
    env: { PATH: binDir },
    piAgentDir: piDir,
    dshHomeDir: dshHome,
    hermesHomeDir: hermesHome,
    opencodeConfigDir: opencodeConfig,
    opencodeDataDir: opencodeData,
    codexHomeDir: codexHome,
    openclawStateDir: join(root, '.openclaw'),
    antigravityConfigDir: join(root, '.gemini', 'config'),
    antigravityBrainDirs: [join(root, '.gemini', 'antigravity-cli', 'brain')],
    extensionFile: fakeExtension,
    opencodeExtensionFile: opencodeExtFile,
    projectRootDir: root,
    runCommand: async (bin, args) => {
      if (bin.includes('hermes')) {
        mkdirSync(hermesHome, { recursive: true });
        if (args[0] === 'plugins') {
          const enabling = args.includes('enable');
          writeFileSync(
            join(hermesHome, 'config.yaml'),
            enabling ? 'plugins:\n  enabled:\n    - context-loom\n' : 'plugins:\n  enabled: []\n',
            'utf8',
          );
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'loom' && args.includes('--pair')) {
          const token = args[args.indexOf('--pair') + 1] ?? '';
          writeFileSync(join(hermesHome, '.env'), `LOOM_AUTH_TOKEN=${token}\n`, 'utf8');
          return { exitCode: 0, stdout: 'Paired and verified', stderr: '' };
        }
        if (args[0] === 'loom' && args.includes('--context-edit')) {
          const val = args[args.indexOf('--context-edit') + 1] === 'on';
          writeFileSync(
            join(hermesHome, 'config.yaml'),
            `plugins:\n  enabled:\n    - context-loom\n  entries:\n    context-loom:\n      settings:\n        enable_context_edit: ${val ? 'true' : 'false'}\n`,
            'utf8',
          );
          return { exitCode: 0, stdout: '', stderr: '' };
        }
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

  assert.equal(detectAgentIntegrations(agentDetection).length, 7);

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
    assert.equal(initial.agents.length, 7);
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
    assert.equal(initial.agents[4]?.id, 'codex');
    assert.equal(initial.agents[4]?.installed, true);
    assert.equal(initial.agents[4]?.connected, false);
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

    // 3b. POST /api/agents/toggle for Hermes connect (auto-pairs), opt-in context-edit toggle & disconnect
    const hermesOnRes = await fetch(`${base}/api/agents/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'hermes', enabled: true }),
    });
    assert.equal(hermesOnRes.status, 200);
    const hermesOn = (await hermesOnRes.json()) as { agent: AgentIntegrationStatus };
    assert.equal(hermesOn.agent.connected, true);
    assert.equal(hermesOn.agent.connectionKind, 'hermes-plugin');
    assert.equal(hermesOn.agent.hermes?.paired, true);
    assert.equal(hermesOn.agent.hermes?.contextEditEnabled, false);
    assert.equal(existsSync(join(hermesHome, 'plugins', 'context-loom', 'plugin.yaml')), true);
    assert.equal(
      existsSync(join(hermesHome, 'plugins', 'context-loom', '.context-loom-managed')),
      true,
    );

    const hermesEditOnRes = await fetch(`${base}/api/agents/hermes/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'context-edit', enabled: true }),
    });
    assert.equal(hermesEditOnRes.status, 200);
    const hermesEditOn = (await hermesEditOnRes.json()) as { agent: AgentIntegrationStatus };
    assert.equal(hermesEditOn.agent.hermes?.contextEditEnabled, true);

    const hermesEditOffRes = await fetch(`${base}/api/agents/hermes/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'context-edit', enabled: false }),
    });
    assert.equal(hermesEditOffRes.status, 200);
    const hermesEditOff = (await hermesEditOffRes.json()) as { agent: AgentIntegrationStatus };
    assert.equal(hermesEditOff.agent.hermes?.contextEditEnabled, false);

    const hermesPairRes = await fetch(`${base}/api/agents/hermes/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'pair' }),
    });
    assert.equal(hermesPairRes.status, 200);
    const hermesPair = (await hermesPairRes.json()) as { agent: AgentIntegrationStatus };
    assert.equal(hermesPair.agent.hermes?.paired, true);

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

    // 3d. POST /api/agents/toggle for Codex config.toml + hooks.json connect & disconnect
    const codexOnRes = await fetch(`${base}/api/agents/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'codex', enabled: true }),
    });
    assert.equal(codexOnRes.status, 200);
    const codexOn = (await codexOnRes.json()) as { agent: AgentIntegrationStatus };
    assert.equal(codexOn.agent.connected, true);
    assert.equal(codexOn.agent.connectionKind, 'managed-shim');
    assert.equal(hasManagedCodexSessionStartHook(codexHome), true);

    const codexOffRes = await fetch(`${base}/api/agents/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'codex', enabled: false }),
    });
    assert.equal(codexOffRes.status, 200);
    const codexOff = (await codexOffRes.json()) as { agent: AgentIntegrationStatus };
    assert.equal(codexOff.agent.connected, false);
    assert.equal(hasManagedCodexSessionStartHook(codexHome), false);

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

test('detectCodexIntegration and toggleAgentIntegration preserve ChatGPT backend, custom providers, user hooks, and manual config', async () => {
  const root = makeTempDir('loom-codex-int-');
  try {
    const emptyBin = join(root, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    const codexHome = join(root, '.codex');

    const absent = detectCodexIntegration({
      env: { PATH: emptyBin },
      codexHomeDir: codexHome,
    });
    assert.equal(absent.installed, false);
    assert.equal(absent.canToggle, false);

    // 1. ChatGPT OAuth install with existing user hooks in hooks.json
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(
      join(codexHome, 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'never-read' } }),
      'utf8',
    );
    writeFileSync(
      join(codexHome, 'config.toml'),
      'model = "gpt-5.3-codex"\napproval_policy = "on-request"\n',
      'utf8',
    );
    writeFileSync(
      join(codexHome, 'hooks.json'),
      JSON.stringify(
        {
          description: 'User hooks',
          hooks: {
            SessionStart: [{ hooks: [{ type: 'command', command: 'echo user-start' }] }],
            PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo guard' }] }],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const detected = detectCodexIntegration({
      env: { PATH: emptyBin },
      codexHomeDir: codexHome,
    });
    assert.equal(detected.installed, true);
    assert.equal(detected.connected, false);
    assert.equal(detected.canToggle, true);
    assert.match(detected.note ?? '', /ChatGPT login/u);

    const connected = await toggleAgentIntegration(
      { agent: 'codex', enabled: true },
      {
        env: { PATH: emptyBin },
        codexHomeDir: codexHome,
        loomBaseUrl: 'http://127.0.0.1:18900',
        projectRootDir: root,
      },
    );
    assert.equal(connected.agent.connected, true);
    assert.equal(connected.agent.connectionKind, 'managed-shim');

    const updatedToml = readFileSync(join(codexHome, 'config.toml'), 'utf8');
    const routing = parseCodexConfigRouting(updatedToml);
    assert.equal(
      routing.openaiBaseUrl,
      'http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Fchatgpt.com/backend-api/codex',
    );
    assert.equal(routing.features.responsesWebsockets, false);
    assert.equal(routing.features.responsesWebsocketsV2, false);

    // Verify hooks.json adheres strictly to Codex HooksFile schema (only description + hooks)
    // and preserves existing user hooks.
    const hooksDoc = JSON.parse(readFileSync(join(codexHome, 'hooks.json'), 'utf8')) as {
      description?: string;
      hooks: {
        SessionStart: Array<{
          hooks: Array<{ type: string; command: string; statusMessage?: string }>;
        }>;
        PreToolUse: unknown[];
      };
    };
    assert.deepEqual(Object.keys(hooksDoc).sort(), ['description', 'hooks']);
    assert.equal(hooksDoc.description, 'User hooks');
    assert.equal(hooksDoc.hooks.PreToolUse.length, 1);
    assert.equal(hooksDoc.hooks.SessionStart.length, 2);
    assert.equal(
      hooksDoc.hooks.SessionStart[1]?.hooks[0]?.statusMessage,
      CODEX_HOOK_STATUS_MESSAGE,
    );

    // Disconnect restores config.toml and hooks.json cleanly without removing user hooks.
    const disconnected = await toggleAgentIntegration(
      { agent: 'codex', enabled: false },
      { env: { PATH: emptyBin }, codexHomeDir: codexHome },
    );
    assert.equal(disconnected.agent.connected, false);
    const restoredToml = readFileSync(join(codexHome, 'config.toml'), 'utf8');
    const restoredRouting = parseCodexConfigRouting(restoredToml);
    assert.equal(restoredRouting.openaiBaseUrl, undefined);
    assert.equal(restoredRouting.features.responsesWebsockets, undefined);
    assert.equal(restoredToml.includes('model = "gpt-5.3-codex"'), true);

    const restoredHooks = JSON.parse(readFileSync(join(codexHome, 'hooks.json'), 'utf8')) as {
      hooks: { SessionStart: unknown[]; PreToolUse: unknown[] };
    };
    assert.equal(restoredHooks.hooks.SessionStart.length, 1);
    assert.equal(restoredHooks.hooks.PreToolUse.length, 1);

    // 2. Custom model_provider connect & lossless restore
    const customHome = join(root, '.codex-custom');
    mkdirSync(customHome, { recursive: true });
    writeFileSync(
      join(customHome, 'config.toml'),
      [
        'model_provider = "corp"',
        '',
        '[model_providers.corp]',
        'name = "Corp Gateway"',
        'base_url = "https://gw.corp.example/v1"',
        'supports_websockets = true',
      ].join('\n'),
      'utf8',
    );
    await toggleAgentIntegration(
      { agent: 'codex', enabled: true },
      {
        env: { PATH: emptyBin },
        codexHomeDir: customHome,
        loomBaseUrl: 'http://127.0.0.1:18900',
        projectRootDir: root,
      },
    );
    const customConnected = parseCodexConfigRouting(
      readFileSync(join(customHome, 'config.toml'), 'utf8'),
    );
    assert.equal(
      customConnected.providerBaseUrls.corp,
      'http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Fgw.corp.example%2Fv1',
    );
    assert.equal(existsSync(join(customHome, 'hooks.json')), true);

    await toggleAgentIntegration(
      { agent: 'codex', enabled: false },
      { env: { PATH: emptyBin }, codexHomeDir: customHome },
    );
    const customRestored = readFileSync(join(customHome, 'config.toml'), 'utf8');
    assert.equal(
      parseCodexConfigRouting(customRestored).providerBaseUrls.corp,
      'https://gw.corp.example/v1',
    );
    assert.match(customRestored, /supports_websockets = true/u);
    assert.equal(existsSync(join(customHome, 'hooks.json')), false);

    // 3. Manual config.toml pointing to Loom is detected as codex-config and protected from clobbering.
    const manualHome = join(root, '.codex-manual');
    mkdirSync(manualHome, { recursive: true });
    writeFileSync(
      join(manualHome, 'config.toml'),
      'openai_base_url = "http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Fapi.openai.com%2Fv1"\n',
      'utf8',
    );
    const manualDetected = detectCodexIntegration({
      env: { PATH: emptyBin },
      codexHomeDir: manualHome,
    });
    assert.equal(manualDetected.connected, true);
    assert.equal(manualDetected.connectionKind, 'codex-config');
    assert.equal(manualDetected.canToggle, false);

    await assert.rejects(
      () =>
        toggleAgentIntegration(
          { agent: 'codex', enabled: false },
          { env: { PATH: emptyBin }, codexHomeDir: manualHome },
        ),
      (error: unknown) => error instanceof AgentToggleError && error.statusCode === 409,
    );

    // 4. Another local loopback proxy in config.toml is detected generically and protected from overwrite.
    const extProxyHome = join(root, '.codex-ext-proxy');
    mkdirSync(extProxyHome, { recursive: true });
    const extProxyToml = [
      'model_provider = "localgw"',
      '',
      '[model_providers.localgw]',
      'base_url = "http://localhost:3425/v1"',
      '',
    ].join('\n');
    writeFileSync(join(extProxyHome, 'config.toml'), extProxyToml, 'utf8');
    const extDetected = detectCodexIntegration({
      env: { PATH: emptyBin },
      codexHomeDir: extProxyHome,
    });
    assert.equal(extDetected.connected, false);
    assert.equal(extDetected.canToggle, false);
    assert.equal(extDetected.externalProxy?.host, 'localhost:3425');
    assert.equal(extDetected.externalProxy?.providerId, 'localgw');

    await assert.rejects(
      () =>
        toggleAgentIntegration(
          { agent: 'codex', enabled: true },
          { env: { PATH: emptyBin }, codexHomeDir: extProxyHome },
        ),
      (error: unknown) => error instanceof AgentToggleError && error.statusCode === 409,
    );
    assert.equal(readFileSync(join(extProxyHome, 'config.toml'), 'utf8'), extProxyToml);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('OpenClaw integration detects state dir, connects/disconnects openclaw.json cleanly, and protects manual installs', async () => {
  const root = makeTempDir('loom-openclaw-toggle-');
  try {
    const emptyBin = join(root, 'empty-bin');
    const openclawBin = join(root, 'openclaw-bin');
    mkdirSync(emptyBin, { recursive: true });
    createFakeExecutable(openclawBin, 'openclaw');

    // 1. Not installed when neither binary nor ~/.openclaw exists
    const missingState = join(root, '.openclaw-missing');
    const missing = detectOpenClawIntegration({
      env: { PATH: emptyBin },
      openclawStateDir: missingState,
    });
    assert.equal(missing.installed, false);
    assert.equal(missing.connected, false);
    assert.equal(missing.canToggle, false);

    // 2. Installed with existing openclaw.json -> connect adds load path + entry with hooks enabled
    const stateDir = join(root, '.openclaw');
    mkdirSync(stateDir, { recursive: true });
    const configPath = join(stateDir, 'openclaw.json');
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          gateway: { port: 18789 },
          plugins: {
            entries: {
              'other-plugin': { enabled: true },
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const pluginDir = join(root, 'loom-pkg');
    mkdirSync(pluginDir, { recursive: true });
    const opts: AgentDetectionOptions = {
      env: { PATH: openclawBin },
      openclawStateDir: stateDir,
      openclawPluginDir: pluginDir,
      loomBaseUrl: 'http://127.0.0.1:18900',
    };

    const before = detectOpenClawIntegration(opts);
    assert.equal(before.installed, true);
    assert.equal(before.connected, false);
    assert.equal(before.canToggle, true);

    const connected = await toggleAgentIntegration({ agent: 'openclaw', enabled: true }, opts);
    assert.equal(connected.agent.connected, true);
    assert.equal(connected.agent.connectionKind, 'managed-shim');
    assert.equal(connected.agent.canToggle, true);

    const afterConnect = JSON.parse(readFileSync(configPath, 'utf8')) as {
      gateway?: { port?: number };
      plugins?: {
        load?: { paths?: string[] };
        entries?: Record<
          string,
          {
            enabled?: boolean;
            hooks?: { allowConversationAccess?: boolean; allowModelRequest?: boolean };
            config?: { baseUrl?: string; autoStart?: boolean };
          }
        >;
      };
    };
    assert.equal(afterConnect.gateway?.port, 18789);
    assert.equal(afterConnect.plugins?.entries?.['other-plugin']?.enabled, true);
    assert.ok(afterConnect.plugins?.load?.paths?.includes(resolve(pluginDir)));
    assert.equal(afterConnect.plugins?.entries?.['context-loom']?.enabled, true);
    assert.equal(
      afterConnect.plugins?.entries?.['context-loom']?.hooks?.allowConversationAccess,
      true,
    );
    assert.equal(afterConnect.plugins?.entries?.['context-loom']?.hooks?.allowModelRequest, true);
    assert.equal(
      afterConnect.plugins?.entries?.['context-loom']?.config?.baseUrl,
      'http://127.0.0.1:18900',
    );

    // 3. Disconnect removes managed path and entry while preserving unrelated settings
    const disconnected = await toggleAgentIntegration({ agent: 'openclaw', enabled: false }, opts);
    assert.equal(disconnected.agent.connected, false);
    assert.equal(disconnected.agent.connectionKind, 'none');

    const afterDisconnect = JSON.parse(readFileSync(configPath, 'utf8')) as {
      gateway?: { port?: number };
      plugins?: { load?: { paths?: string[] }; entries?: Record<string, unknown> };
    };
    assert.equal(afterDisconnect.gateway?.port, 18789);
    assert.equal(afterDisconnect.plugins?.load, undefined);
    assert.equal(afterDisconnect.plugins?.entries?.['context-loom'], undefined);
    assert.ok(afterDisconnect.plugins?.entries?.['other-plugin']);

    // 4. Manual ClawHub/npm install without managed marker is protected from clobbering
    const manualDir = join(root, '.openclaw-manual');
    mkdirSync(manualDir, { recursive: true });
    writeFileSync(
      join(manualDir, 'openclaw.json'),
      JSON.stringify({
        plugins: {
          installs: { 'context-loom': { source: 'clawhub' } },
          entries: { 'context-loom': { enabled: true } },
        },
      }),
      'utf8',
    );
    const manualDetected = detectOpenClawIntegration({
      env: { PATH: emptyBin },
      openclawStateDir: manualDir,
    });
    assert.equal(manualDetected.connected, true);
    assert.equal(manualDetected.connectionKind, 'openclaw-plugin');
    assert.equal(manualDetected.canToggle, false);

    await assert.rejects(
      () =>
        toggleAgentIntegration(
          { agent: 'openclaw', enabled: false },
          { env: { PATH: emptyBin }, openclawStateDir: manualDir },
        ),
      (error: unknown) => error instanceof AgentToggleError && error.statusCode === 409,
    );

    // 5. detectAgentIntegrations includes openclaw in its roster
    const all = detectAgentIntegrations(opts);
    assert.ok(all.some((a) => a.id === 'openclaw'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity integration detects CLI/brain dirs, installs/removes managed plugin, and protects unmanaged plugins', async () => {
  const root = makeTempDir('loom-ag-int-');
  try {
    const emptyBin = join(root, 'empty-bin');
    const binDir = join(root, 'bin');
    const configDir = join(root, '.gemini', 'config');
    const cliBrain = join(root, '.gemini', 'antigravity-cli', 'brain');
    mkdirSync(emptyBin, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    // 1. Absent when neither binary nor ~/.gemini/antigravity* exists
    const absent = detectAntigravityIntegration({
      env: { PATH: emptyBin },
      antigravityConfigDir: configDir,
      antigravityBrainDirs: [cliBrain],
    });
    assert.equal(absent.installed, false);
    assert.equal(absent.connected, false);
    assert.equal(absent.canToggle, false);

    // 2. Detected via agy CLI + managed connect/disconnect
    createFakeExecutable(binDir, 'agy');
    const opts: AgentDetectionOptions = {
      env: { PATH: binDir },
      antigravityConfigDir: configDir,
      antigravityBrainDirs: [cliBrain],
    };
    const detected = detectAntigravityIntegration(opts);
    assert.equal(detected.installed, true);
    assert.equal(detected.connected, false);
    assert.equal(detected.canToggle, true);

    const connected = await toggleAgentIntegration({ agent: 'antigravity', enabled: true }, opts);
    assert.equal(connected.agent.connected, true);
    assert.equal(connected.agent.connectionKind, 'managed-shim');
    const pluginDir = join(configDir, 'plugins', 'context-loom');
    assert.equal(existsSync(join(pluginDir, 'plugin.json')), true);
    assert.equal(existsSync(join(pluginDir, 'hooks.json')), true);
    assert.equal(existsSync(join(pluginDir, 'hook.mjs')), true);
    assert.equal(existsSync(join(pluginDir, 'assets', 'logo.svg')), true);
    assert.equal(existsSync(join(pluginDir, '.context-loom-managed')), true);

    const disconnected = await toggleAgentIntegration(
      { agent: 'antigravity', enabled: false },
      opts,
    );
    assert.equal(disconnected.agent.connected, false);
    assert.equal(disconnected.agent.connectionKind, 'none');
    assert.equal(existsSync(pluginDir), false);

    // 3. Unmanaged plugin without marker is protected from removal
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, 'plugin.json'), '{"name":"context-loom"}\n', 'utf8');
    const unmanaged = detectAntigravityIntegration(opts);
    assert.equal(unmanaged.connected, true);
    assert.equal(unmanaged.connectionKind, 'antigravity-plugin');
    assert.equal(unmanaged.canToggle, false);

    await assert.rejects(
      () => toggleAgentIntegration({ agent: 'antigravity', enabled: false }, opts),
      (error: unknown) => error instanceof AgentToggleError && error.statusCode === 409,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
