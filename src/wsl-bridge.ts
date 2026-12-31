import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { detectAntigravityIntegration, detectCodexIntegration } from './agent-integrations.ts';

export const CROSS_ENV_AGENT_IDS = ['codex', 'antigravity', 'pi', 'dsh', 'openclaw'] as const;
export type CrossEnvAgentId = (typeof CROSS_ENV_AGENT_IDS)[number];

export type HostEnvironmentKind = 'wsl' | 'windows' | 'other';
export type PeerEnvironmentKind = 'windows' | 'wsl';
export type PeerAgentLiveKind = 'managed' | 'unmanaged' | 'none';

export interface PeerEnvironment {
  id: string;
  kind: PeerEnvironmentKind;
  label: string;
  distro?: string;
  username: string;
  homeDir: string;
}

export interface PeerAgentStatus {
  id: CrossEnvAgentId;
  name: string;
  installed: boolean;
  configDir: string;
  sessionRoots: string[];
  existingSessionRoots: string[];
  canHistorySync: boolean;
  historySyncEnabled: boolean;
  canLiveConnect: boolean;
  liveConnected: boolean;
  liveConnectionKind: PeerAgentLiveKind;
  liveNote?: string;
}

export interface PeerEnvironmentStatus extends PeerEnvironment {
  agents: PeerAgentStatus[];
}

export interface CrossEnvDetectionResult {
  hostKind: HostEnvironmentKind;
  hostDistro?: string;
  supported: boolean;
  environments: PeerEnvironmentStatus[];
  detectedAt: string;
  note?: string;
}

export interface CrossEnvCommandResult {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
}

export type CrossEnvCommandRunner = (
  command: string,
  args: string[],
) => Promise<CrossEnvCommandResult | null>;

export interface CrossEnvDetectionOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  procVersion?: string;
  mntRoot?: string;
  wslUncRoot?: string;
  extraRoots?: Partial<Record<CrossEnvAgentId, string[]>>;
  runCommand?: CrossEnvCommandRunner;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 3_000;
const WINDOWS_SYSTEM_USER_DIRS = new Set([
  'public',
  'default',
  'default user',
  'all users',
  'defaultapppool',
]);
const IGNORED_WSL_DISTROS = new Set(['docker-desktop', 'docker-desktop-data']);

function readProcVersionSafe(): string {
  try {
    return readFileSync('/proc/version', 'utf8');
  } catch {
    return '';
  }
}

export function isWslEnvironment(
  options: Pick<CrossEnvDetectionOptions, 'platform' | 'env' | 'procVersion'> = {},
): boolean {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') return false;
  const env = options.env ?? process.env;
  if (env.WSL_DISTRO_NAME?.trim() || env.WSL_INTEROP?.trim()) {
    return true;
  }
  const procVersion = options.procVersion ?? readProcVersionSafe();
  return /microsoft/iu.test(procVersion);
}

export function detectHostEnvironment(
  options: Pick<CrossEnvDetectionOptions, 'platform' | 'env' | 'procVersion'> = {},
): { kind: HostEnvironmentKind; distro?: string } {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    return { kind: 'windows' };
  }
  if (isWslEnvironment(options)) {
    const env = options.env ?? process.env;
    const distro = env.WSL_DISTRO_NAME?.trim();
    return distro ? { kind: 'wsl', distro } : { kind: 'wsl' };
  }
  return { kind: 'other' };
}

function decodeCommandOutput(raw: Buffer | string): string {
  if (typeof raw === 'string') {
    return raw.replace(/^\uFEFF/u, '').replaceAll('\0', '');
  }
  if (raw.length === 0) return '';
  // wsl.exe outputs UTF-16LE on Windows (with or without BOM).
  const hasUtf16LeBom = raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe;
  let looksUtf16Le = hasUtf16LeBom;
  if (!looksUtf16Le && raw.length >= 2) {
    let oddNulls = 0;
    const samplePairs = Math.min(32, Math.floor(raw.length / 2));
    for (let i = 0; i < samplePairs; i++) {
      if (raw[i * 2 + 1] === 0) oddNulls++;
    }
    looksUtf16Le = samplePairs > 0 && oddNulls / samplePairs >= 0.5;
  }
  const text = looksUtf16Le ? raw.toString('utf16le') : raw.toString('utf8');
  return text.replace(/^\uFEFF/u, '').replaceAll('\0', '');
}

export function parseWslDistroList(raw: Buffer | string): string[] {
  const text = decodeCommandOutput(raw);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawLine of text.split(/\r?\n/u)) {
    const name = rawLine.trim();
    if (!name) continue;
    const lower = name.toLowerCase();
    if (IGNORED_WSL_DISTROS.has(lower)) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(name);
  }
  return out;
}

export function windowsPathToWsl(winPath: string, mntRoot = '/mnt'): string | null {
  const trimmed = winPath.trim().replace(/^"(.*)"$/u, '$1');
  const match = /^([A-Za-z]):(?:[\\/](.*))?$/u.exec(trimmed);
  if (!match) return null;
  const drive = match[1]?.toLowerCase();
  if (!drive) return null;
  const rest = (match[2] ?? '').replace(/\\/gu, '/').replace(/^\/+/u, '').replace(/\/+$/u, '');
  const base = `${mntRoot.replace(/\/+$/u, '')}/${drive}`;
  return rest ? `${base}/${rest}` : base;
}

function isDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function defaultRunCrossEnvCommand(
  command: string,
  args: string[],
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
): Promise<CrossEnvCommandResult | null> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (result: CrossEnvCommandResult | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      resolvePromise(null);
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore kill failures
      }
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    child.on('error', () => finish(null));
    child.on('close', (code) => {
      finish({
        exitCode: code ?? -1,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    });
  });
}

function normalizeRootKey(p: string): string {
  return resolve(p).replace(/[\\/]+$/u, '');
}

function hasAnyRootEnabled(roots: string[], configuredExtraRoots: string[] | undefined): boolean {
  if (!configuredExtraRoots || configuredExtraRoots.length === 0 || roots.length === 0) {
    return false;
  }
  const configuredSet = new Set(configuredExtraRoots.map((entry) => normalizeRootKey(entry)));
  return roots.some((root) => configuredSet.has(normalizeRootKey(root)));
}

async function detectWindowsPeersFromWsl(
  options: CrossEnvDetectionOptions,
): Promise<PeerEnvironment[]> {
  const mntRoot = options.mntRoot ?? '/mnt';
  const runCommand = options.runCommand ?? defaultRunCrossEnvCommand;
  const peers: PeerEnvironment[] = [];
  const seenHomes = new Set<string>();

  const pushPeer = (homeDir: string) => {
    const resolvedHome = resolve(homeDir);
    const key = resolvedHome.toLowerCase();
    if (seenHomes.has(key) || !isDirectory(resolvedHome)) return;
    seenHomes.add(key);
    const username = basename(resolvedHome) || 'user';
    peers.push({
      id: `windows:${username}`,
      kind: 'windows',
      label: `Windows (${username})`,
      username,
      homeDir: resolvedHome,
    });
  };

  // Prefer the active Windows user via cmd.exe when WSL interop is available.
  const cmdResult = await runCommand('cmd.exe', ['/c', 'echo', '%USERPROFILE%']);
  if (cmdResult && cmdResult.exitCode === 0) {
    const rawLine = decodeCommandOutput(cmdResult.stdout)
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.includes('%USERPROFILE%'));
    if (rawLine) {
      const wslHome = windowsPathToWsl(rawLine, mntRoot);
      if (wslHome) pushPeer(wslHome);
    }
  }

  // Fallback / additional users under /mnt/c/Users.
  const usersDir = join(mntRoot, 'c', 'Users');
  if (isDirectory(usersDir)) {
    try {
      for (const entry of readdirSync(usersDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('.')) continue;
        if (WINDOWS_SYSTEM_USER_DIRS.has(entry.name.toLowerCase())) continue;
        pushPeer(join(usersDir, entry.name));
      }
    } catch {
      // Ignore permission errors reading /mnt/c/Users.
    }
  }

  return peers;
}

function hasAnyAgentDir(homeDir: string): boolean {
  return (
    existsSync(join(homeDir, '.codex')) ||
    existsSync(join(homeDir, '.gemini')) ||
    existsSync(join(homeDir, '.pi', 'agent')) ||
    existsSync(join(homeDir, '.dsh')) ||
    existsSync(join(homeDir, '.openclaw'))
  );
}

async function detectWslPeersFromWindows(
  options: CrossEnvDetectionOptions,
): Promise<PeerEnvironment[]> {
  const runCommand = options.runCommand ?? defaultRunCrossEnvCommand;
  const wslUncRoot = options.wslUncRoot ?? '\\\\wsl.localhost';
  const result = await runCommand('wsl.exe', ['-l', '-q']);
  if (result?.exitCode !== 0) return [];

  const distros = parseWslDistroList(result.stdout);
  const peers: PeerEnvironment[] = [];

  for (const distro of distros) {
    const homeBase = join(wslUncRoot, distro, 'home');
    let addedUserForDistro = false;
    if (isDirectory(homeBase)) {
      try {
        for (const entry of readdirSync(homeBase, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          if (entry.name.startsWith('.') || entry.name === 'lost+found') continue;
          const userHome = join(homeBase, entry.name);
          peers.push({
            id: `wsl:${distro}:${entry.name}`,
            kind: 'wsl',
            label: `WSL · ${distro} (${entry.name})`,
            distro,
            username: entry.name,
            homeDir: userHome,
          });
          addedUserForDistro = true;
        }
      } catch {
        // Ignore unreadable distro home directory.
      }
    }

    if (!addedUserForDistro) {
      const rootHome = join(wslUncRoot, distro, 'root');
      if (isDirectory(rootHome) && hasAnyAgentDir(rootHome)) {
        peers.push({
          id: `wsl:${distro}:root`,
          kind: 'wsl',
          label: `WSL · ${distro} (root)`,
          distro,
          username: 'root',
          homeDir: rootHome,
        });
      }
    }
  }

  return peers;
}

export async function detectPeerEnvironments(
  options: CrossEnvDetectionOptions = {},
): Promise<PeerEnvironment[]> {
  const host = detectHostEnvironment(options);
  if (host.kind === 'wsl') {
    return detectWindowsPeersFromWsl(options);
  }
  if (host.kind === 'windows') {
    return detectWslPeersFromWindows(options);
  }
  return [];
}

function detectPeerCodex(
  peer: PeerEnvironment,
  hostKind: HostEnvironmentKind,
  extraRoots: string[] | undefined,
): PeerAgentStatus {
  const configDir = join(peer.homeDir, '.codex');
  const codex = detectCodexIntegration({
    codexHomeDir: configDir,
    env: {},
    platform: peer.kind === 'windows' ? 'win32' : 'linux',
  });
  const sessionRoots = [configDir];
  const existingSessionRoots = existsSync(configDir) ? [configDir] : [];
  const installed = codex.installed;
  const historySyncEnabled = hasAnyRootEnabled(sessionRoots, extraRoots);
  const wslToWindows = hostKind === 'wsl' && peer.kind === 'windows';

  let liveConnectionKind: PeerAgentLiveKind = 'none';
  if (codex.connected) {
    liveConnectionKind = codex.connectionKind === 'managed-shim' ? 'managed' : 'unmanaged';
  }

  let canLiveConnect = false;
  let liveNote: string | undefined;
  if (wslToWindows) {
    if (!installed) {
      canLiveConnect = false;
    } else if (liveConnectionKind === 'unmanaged') {
      canLiveConnect = false;
      liveNote =
        'Windows Codex config.toml manually points to Context Loom; edit it directly to disconnect.';
    } else {
      canLiveConnect = true;
      liveNote = codex.connected
        ? 'Connected via Windows .codex/config.toml (routed to 127.0.0.1 via WSL localhost forwarding).'
        : 'Routes Windows Codex (Desktop & CLI) through WSL Context Loom via 127.0.0.1 localhost forwarding.';
    }
  } else if (hostKind === 'windows' && peer.kind === 'wsl' && installed) {
    liveNote =
      'Windows -> WSL live capture requires WSL networkingMode=mirrored; use History Sync for zero-config inspection.';
  }

  return {
    id: 'codex',
    name: 'Codex',
    installed,
    configDir,
    sessionRoots,
    existingSessionRoots,
    canHistorySync: installed,
    historySyncEnabled,
    canLiveConnect,
    liveConnected: codex.connected,
    liveConnectionKind,
    ...(liveNote ? { liveNote } : {}),
  };
}

function detectPeerAntigravity(
  peer: PeerEnvironment,
  hostKind: HostEnvironmentKind,
  extraRoots: string[] | undefined,
): PeerAgentStatus {
  const geminiBase = join(peer.homeDir, '.gemini');
  const configDir = join(geminiBase, 'config');
  const brainDirs = [
    join(geminiBase, 'antigravity-cli', 'brain'),
    join(geminiBase, 'antigravity', 'brain'),
    join(geminiBase, 'antigravity-ide', 'brain'),
  ];
  const antigravity = detectAntigravityIntegration({
    antigravityConfigDir: configDir,
    antigravityBrainDirs: brainDirs,
    env: {},
    platform: peer.kind === 'windows' ? 'win32' : 'linux',
  });
  const existingSessionRoots = brainDirs.filter((dir) => existsSync(dir));
  const sessionRoots =
    existingSessionRoots.length > 0
      ? existingSessionRoots
      : brainDirs.filter((dir) => existsSync(dirname(dir)));
  const effectiveSessionRoots = sessionRoots.length > 0 ? sessionRoots : brainDirs;
  const installed = antigravity.installed;
  const historySyncEnabled = hasAnyRootEnabled(effectiveSessionRoots, extraRoots);
  const wslToWindows = hostKind === 'wsl' && peer.kind === 'windows';

  let liveConnectionKind: PeerAgentLiveKind = 'none';
  if (antigravity.connected) {
    liveConnectionKind = antigravity.connectionKind === 'managed-shim' ? 'managed' : 'unmanaged';
  }

  let canLiveConnect = false;
  let liveNote: string | undefined;
  if (wslToWindows) {
    if (!installed) {
      canLiveConnect = false;
    } else if (!antigravity.canToggle && antigravity.connected) {
      canLiveConnect = false;
      liveNote =
        'Found an unmanaged Antigravity plugin in Windows .gemini/config/plugins/context-loom.';
    } else if (!antigravity.canToggle && !antigravity.connected) {
      canLiveConnect = false;
      liveNote = antigravity.note;
    } else {
      canLiveConnect = true;
      liveNote = antigravity.connected
        ? 'Connected via Windows .gemini/config/plugins/context-loom (hooks sync to 127.0.0.1).'
        : 'Installs the Context Loom hook plugin into Windows .gemini/config/plugins/context-loom.';
    }
  } else if (hostKind === 'windows' && peer.kind === 'wsl' && installed) {
    liveNote =
      'Windows -> WSL live capture requires WSL networkingMode=mirrored; use History Sync for zero-config inspection.';
  }

  return {
    id: 'antigravity',
    name: 'Antigravity',
    installed,
    configDir,
    sessionRoots: effectiveSessionRoots,
    existingSessionRoots,
    canHistorySync: installed,
    historySyncEnabled,
    canLiveConnect,
    liveConnected: antigravity.connected,
    liveConnectionKind,
    ...(liveNote ? { liveNote } : {}),
  };
}

function detectPeerHistoryOnlyAgent(
  peer: PeerEnvironment,
  agent: 'pi' | 'dsh' | 'openclaw',
  extraRoots: string[] | undefined,
): PeerAgentStatus {
  let name: string;
  let configDir: string;
  let sessionRoot: string;

  if (agent === 'pi') {
    name = 'Pi';
    configDir = join(peer.homeDir, '.pi', 'agent');
    sessionRoot = join(configDir, 'sessions');
  } else if (agent === 'dsh') {
    name = 'DeepSeek Harness (DSH)';
    configDir = join(peer.homeDir, '.dsh');
    sessionRoot = join(configDir, 'sessions');
  } else {
    name = 'OpenClaw';
    configDir = join(peer.homeDir, '.openclaw');
    sessionRoot = configDir;
  }

  const installed = existsSync(configDir) || existsSync(sessionRoot);
  const existingSessionRoots = existsSync(sessionRoot) ? [sessionRoot] : [];
  const sessionRoots = [sessionRoot];
  const historySyncEnabled = hasAnyRootEnabled(sessionRoots, extraRoots);

  return {
    id: agent,
    name,
    installed,
    configDir,
    sessionRoots,
    existingSessionRoots,
    canHistorySync: installed,
    historySyncEnabled,
    canLiveConnect: false,
    liveConnected: false,
    liveConnectionKind: 'none',
    ...(installed
      ? {
          liveNote:
            'Cross-environment integration supports read-only History Sync in this release.',
        }
      : {}),
  };
}

export function detectPeerAgents(
  peer: PeerEnvironment,
  options: {
    hostKind: HostEnvironmentKind;
    extraRoots?: Partial<Record<CrossEnvAgentId, string[]>>;
  },
): PeerAgentStatus[] {
  const extraRoots = options.extraRoots ?? {};
  return [
    detectPeerCodex(peer, options.hostKind, extraRoots.codex),
    detectPeerAntigravity(peer, options.hostKind, extraRoots.antigravity),
    detectPeerHistoryOnlyAgent(peer, 'pi', extraRoots.pi),
    detectPeerHistoryOnlyAgent(peer, 'dsh', extraRoots.dsh),
    detectPeerHistoryOnlyAgent(peer, 'openclaw', extraRoots.openclaw),
  ];
}

export async function detectCrossEnvIntegrations(
  options: CrossEnvDetectionOptions = {},
): Promise<CrossEnvDetectionResult> {
  const host = detectHostEnvironment(options);
  const detectedAt = new Date().toISOString();

  if (host.kind === 'other') {
    return {
      hostKind: 'other',
      supported: false,
      environments: [],
      detectedAt,
      note: 'Cross-environment detection is available on Windows (for WSL distros) and inside WSL (for the Windows host).',
    };
  }

  const peers = await detectPeerEnvironments(options);
  const environments: PeerEnvironmentStatus[] = peers.map((peer) => ({
    ...peer,
    agents: detectPeerAgents(peer, {
      hostKind: host.kind,
      ...(options.extraRoots ? { extraRoots: options.extraRoots } : {}),
    }),
  }));

  let note: string | undefined;
  if (environments.length === 0) {
    note =
      host.kind === 'wsl'
        ? 'No accessible Windows user directories were detected under /mnt/c/Users.'
        : 'No WSL distributions with accessible home directories were detected.';
  } else if (host.kind === 'windows') {
    note =
      'History Sync reads WSL sessions via \\\\wsl.localhost without modifying WSL configs. Live capture from WSL to Windows requires networkingMode=mirrored.';
  }

  return {
    hostKind: host.kind,
    ...(host.distro ? { hostDistro: host.distro } : {}),
    supported: true,
    environments,
    detectedAt,
    ...(note ? { note } : {}),
  };
}
