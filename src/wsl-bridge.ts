import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  AgentToggleError,
  detectAntigravityIntegration,
  detectCodexIntegration,
  detectOpenClawIntegration,
  detectPiIntegration,
  toggleAgentIntegration,
} from './agent-integrations.ts';
import {
  type ExternalLoopbackProxyInfo,
  installManagedCodexIntegration,
  uninstallManagedCodexIntegration,
} from './codex-config.ts';
import { uninstallPi } from './install.ts';
import { projectRoot } from './runtime-paths.ts';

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
  externalProxy?: ExternalLoopbackProxyInfo;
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
  projectRootDir?: string;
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
  'defaultaccount',
  'wdagutilityaccount',
  'guest',
  'codexsandboxoffline',
  'codexsandboxonline',
]);
const IGNORED_WSL_DISTROS = new Set(['docker-desktop', 'docker-desktop-data']);

function isWindowsSystemOrSandboxUserDir(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return true;
  if (WINDOWS_SYSTEM_USER_DIRS.has(lower)) return true;
  // OpenAI Codex for Windows creates local sandbox accounts under C:\Users\CodexSandbox*.
  if (lower.startsWith('codexsandbox')) return true;
  return false;
}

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

export function wslPathToWindowsPath(
  posixPath: string,
  distro?: string,
  mntRoot = '/mnt',
): string | null {
  const trimmed = posixPath.trim();
  const winDriveMatch = /^([A-Za-z]):(?:[\\/](.*))?$/u.exec(trimmed);
  if (winDriveMatch?.[1]) {
    const drive = winDriveMatch[1].toUpperCase();
    const rest = (winDriveMatch[2] ?? '').replace(/[\\/]+$/u, '').replace(/\//gu, '\\');
    return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
  }
  if (trimmed.startsWith('\\\\')) {
    return trimmed.replace(/[\\/]+$/u, '');
  }
  if (!trimmed.startsWith('/')) return null;
  const normalizedMnt = mntRoot.replace(/\/+$/u, '');
  const mntPrefix = `${normalizedMnt}/`;
  if (trimmed.startsWith(mntPrefix)) {
    const afterMnt = trimmed.slice(mntPrefix.length);
    const mntMatch = /^([a-zA-Z])(?:\/(.*))?$/u.exec(afterMnt);
    if (mntMatch?.[1]) {
      const drive = mntMatch[1].toUpperCase();
      const rest = (mntMatch[2] ?? '').replace(/\/+$/u, '').replace(/\//gu, '\\');
      return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
    }
  }
  const cleanDistro = distro?.trim();
  if (!cleanDistro) return null;
  const rel = trimmed.replace(/^\/+/u, '').replace(/\/+$/u, '').replace(/\//gu, '\\');
  return rel ? `\\\\wsl.localhost\\${cleanDistro}\\${rel}` : `\\\\wsl.localhost\\${cleanDistro}`;
}

export function wslPathToWindowsFileUrl(
  posixPath: string,
  distro?: string,
  mntRoot = '/mnt',
): string | null {
  const trimmed = posixPath.trim();
  const encodeSegments = (raw: string) =>
    raw
      .split(/[\\/]/u)
      .filter((seg) => seg.length > 0)
      .map((seg) => encodeURIComponent(seg))
      .join('/');
  const winDriveMatch = /^([A-Za-z]):(?:[\\/](.*))?$/u.exec(trimmed);
  if (winDriveMatch?.[1]) {
    const drive = winDriveMatch[1].toUpperCase();
    const encoded = encodeSegments(winDriveMatch[2] ?? '');
    return encoded ? `file:///${drive}:/${encoded}` : `file:///${drive}:/`;
  }
  if (!trimmed.startsWith('/')) return null;
  const normalizedMnt = mntRoot.replace(/\/+$/u, '');
  const mntPrefix = `${normalizedMnt}/`;
  if (trimmed.startsWith(mntPrefix)) {
    const afterMnt = trimmed.slice(mntPrefix.length);
    const mntMatch = /^([a-zA-Z])(?:\/(.*))?$/u.exec(afterMnt);
    if (mntMatch?.[1]) {
      const drive = mntMatch[1].toUpperCase();
      const encoded = encodeSegments(mntMatch[2] ?? '');
      return encoded ? `file:///${drive}:/${encoded}` : `file:///${drive}:/`;
    }
  }
  const cleanDistro = distro?.trim();
  if (!cleanDistro) return null;
  const encoded = encodeSegments(trimmed);
  return encoded
    ? `file://wsl.localhost/${encodeURIComponent(cleanDistro)}/${encoded}`
    : `file://wsl.localhost/${encodeURIComponent(cleanDistro)}/`;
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
  // Once the primary %USERPROFILE% user is found, only surface additional user directories
  // that actually contain an installed agent (avoiding empty/service/sandbox accounts).
  const hasPrimaryUser = peers.length > 0;
  const usersDir = join(mntRoot, 'c', 'Users');
  if (isDirectory(usersDir)) {
    try {
      for (const entry of readdirSync(usersDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('.')) continue;
        if (isWindowsSystemOrSandboxUserDir(entry.name)) continue;
        const candidate = join(usersDir, entry.name);
        if (hasPrimaryUser && !hasAnyAgentDir(candidate)) continue;
        pushPeer(candidate);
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
    } else if (codex.externalProxy) {
      canLiveConnect = false;
      liveNote = `Windows Codex config.toml is already routed through another local proxy (${codex.externalProxy.url}). Overwriting config.toml would conflict with that proxy (and WSL cannot reach Windows 127.0.0.1 under NAT). Chain Context Loom (/proxy/@codex/...) as that proxy's upstream or use History Sync.`;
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
    ...(codex.externalProxy ? { externalProxy: codex.externalProxy } : {}),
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

const MANAGED_PI_SHIM_MARKER = '// Managed by Context Loom';
const MANAGED_OPENCLAW_STATE_FILE = '.context-loom-managed.json';
const OPENCLAW_PLUGIN_ID = 'context-loom';

function resolveWindowsPiEntryPath(projectRootDir: string): string {
  const compiled = join(resolve(projectRootDir), 'dist', 'extensions', 'pi.js');
  if (existsSync(compiled)) return compiled;
  return join(resolve(projectRootDir), 'extensions', 'pi.js');
}

function normalizeCrossPlatformPathKey(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/[\\/]+$/u, '')
    .toLowerCase();
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function installWindowsPiShim(agentDir: string, targetFileUrl: string): void {
  const target = join(resolve(agentDir), 'extensions', 'context-loom.ts');
  const content = `${MANAGED_PI_SHIM_MARKER}\nexport { default } from ${JSON.stringify(targetFileUrl)};\n`;
  mkdirSync(dirname(target), { recursive: true });
  const existingStat = lstatSync(target, { throwIfNoEntry: false });
  if (existingStat) {
    if (!existingStat.isFile()) {
      throw new AgentToggleError(`Refusing to overwrite non-file Pi extension at ${target}`, 409);
    }
    const existing = readFileSync(target, 'utf8');
    if (existing.split(/\r?\n/u, 1)[0] !== MANAGED_PI_SHIM_MARKER) {
      throw new AgentToggleError(
        `Refusing to overwrite unmanaged Pi extension at ${target}; edit or remove it manually.`,
        409,
      );
    }
    if (existing === content) return;
  }
  writeFileSync(target, content, 'utf8');
}

interface ManagedWindowsOpenClawState {
  managedPath: string;
  hadEntryBefore: boolean;
  addedLoadPath: boolean;
  updatedAt: string;
}

function readWindowsOpenClawManagedState(stateDir: string): ManagedWindowsOpenClawState | null {
  const statePath = join(resolve(stateDir), MANAGED_OPENCLAW_STATE_FILE);
  if (!existsSync(statePath)) return null;
  try {
    const parsed = JSON.parse(
      readFileSync(statePath, 'utf8'),
    ) as Partial<ManagedWindowsOpenClawState>;
    if (typeof parsed.managedPath !== 'string' || !parsed.managedPath.trim()) return null;
    return {
      managedPath: parsed.managedPath,
      hadEntryBefore: parsed.hadEntryBefore === true,
      addedLoadPath: parsed.addedLoadPath === true,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch {
    return null;
  }
}

function installWindowsOpenClawIntegration(opts: {
  stateDir: string;
  winPluginPath: string;
  loomBaseUrl: string;
}): void {
  const configPath = join(resolve(opts.stateDir), 'openclaw.json');
  mkdirSync(resolve(opts.stateDir), { recursive: true });

  let rootObj: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, 'utf8').trim();
    if (raw) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new AgentToggleError(
          `Refusing to rewrite ${configPath} because it uses comments or JSON5 syntax. Add "${opts.winPluginPath}" to plugins.load.paths and enable plugins.entries["context-loom"] manually.`,
          409,
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new AgentToggleError(`Invalid OpenClaw config object in ${configPath}`, 409);
      }
      rootObj = parsed as Record<string, unknown>;
    }
  }

  const plugins = { ...(asPlainObject(rootObj.plugins) ?? {}) };
  const load = { ...(asPlainObject(plugins.load) ?? {}) };
  const existingPaths = Array.isArray(load.paths)
    ? load.paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    : [];
  const targetKey = normalizeCrossPlatformPathKey(opts.winPluginPath);
  const alreadyHasPath = existingPaths.some(
    (entry) => normalizeCrossPlatformPathKey(entry) === targetKey,
  );
  const nextPaths = alreadyHasPath ? existingPaths : [...existingPaths, opts.winPluginPath];

  const entries = { ...(asPlainObject(plugins.entries) ?? {}) };
  const prevEntry = asPlainObject(entries[OPENCLAW_PLUGIN_ID]);
  const prevHooks = asPlainObject(prevEntry?.hooks) ?? {};
  const prevConfig = asPlainObject(prevEntry?.config) ?? {};

  entries[OPENCLAW_PLUGIN_ID] = {
    ...(prevEntry ?? {}),
    enabled: true,
    hooks: {
      ...prevHooks,
      allowConversationAccess: true,
      allowModelRequest: true,
    },
    config: {
      ...prevConfig,
      enabled: true,
      baseUrl: opts.loomBaseUrl,
      autoStart: false,
    },
  };

  load.paths = nextPaths;
  plugins.load = load;
  plugins.entries = entries;
  rootObj.plugins = plugins;

  writeFileSync(configPath, `${JSON.stringify(rootObj, null, 2)}\n`, 'utf8');
  const existingState = readWindowsOpenClawManagedState(opts.stateDir);
  const state: ManagedWindowsOpenClawState = {
    managedPath: opts.winPluginPath,
    hadEntryBefore: existingState ? existingState.hadEntryBefore : prevEntry !== undefined,
    addedLoadPath: existingState ? existingState.addedLoadPath : !alreadyHasPath,
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(
    join(resolve(opts.stateDir), MANAGED_OPENCLAW_STATE_FILE),
    `${JSON.stringify(state, null, 2)}\n`,
    'utf8',
  );
}

function uninstallWindowsOpenClawIntegration(stateDir: string): void {
  const managedState = readWindowsOpenClawManagedState(stateDir);
  const configPath = join(resolve(stateDir), 'openclaw.json');
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, 'utf8').trim();
    if (raw) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new AgentToggleError(
          `Refusing to rewrite ${configPath} because it uses comments or JSON5 syntax; remove context-loom manually.`,
          409,
        );
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rootObj = parsed as Record<string, unknown>;
        const plugins = asPlainObject(rootObj.plugins);
        if (plugins) {
          const load = asPlainObject(plugins.load);
          if (load && Array.isArray(load.paths) && managedState?.managedPath) {
            const targetKey = normalizeCrossPlatformPathKey(managedState.managedPath);
            const filtered = load.paths.filter(
              (p) => typeof p !== 'string' || normalizeCrossPlatformPathKey(p) !== targetKey,
            );
            if (filtered.length > 0) {
              load.paths = filtered;
            } else {
              delete load.paths;
            }
            if (Object.keys(load).length === 0) delete plugins.load;
          }
          const entries = asPlainObject(plugins.entries);
          if (entries && Object.hasOwn(entries, OPENCLAW_PLUGIN_ID)) {
            if (managedState?.hadEntryBefore) {
              const prev = asPlainObject(entries[OPENCLAW_PLUGIN_ID]) ?? {};
              entries[OPENCLAW_PLUGIN_ID] = { ...prev, enabled: false };
            } else {
              delete entries[OPENCLAW_PLUGIN_ID];
            }
            if (Object.keys(entries).length === 0) delete plugins.entries;
          }
          if (Object.keys(plugins).length === 0) delete rootObj.plugins;
        }
        writeFileSync(configPath, `${JSON.stringify(rootObj, null, 2)}\n`, 'utf8');
      }
    }
  }
  const statePath = join(resolve(stateDir), MANAGED_OPENCLAW_STATE_FILE);
  if (existsSync(statePath)) unlinkSync(statePath);
}

function detectPeerPi(
  peer: PeerEnvironment,
  hostKind: HostEnvironmentKind,
  hostDistro: string | undefined,
  extraRoots: string[] | undefined,
  projectRootDir: string,
  mntRoot: string,
): PeerAgentStatus {
  const configDir = join(peer.homeDir, '.pi', 'agent');
  const sessionRoot = join(configDir, 'sessions');
  const pi = detectPiIntegration({
    piAgentDir: configDir,
    env: {},
    platform: peer.kind === 'windows' ? 'win32' : 'linux',
  });
  const installed = pi.installed || existsSync(sessionRoot);
  const existingSessionRoots = existsSync(sessionRoot) ? [sessionRoot] : [];
  const sessionRoots = [sessionRoot];
  const historySyncEnabled = hasAnyRootEnabled(sessionRoots, extraRoots);
  const wslToWindows = hostKind === 'wsl' && peer.kind === 'windows';

  let liveConnectionKind: PeerAgentLiveKind = 'none';
  if (pi.connected) {
    liveConnectionKind = pi.connectionKind === 'managed-shim' ? 'managed' : 'unmanaged';
  }

  let canLiveConnect = false;
  let liveNote: string | undefined;
  if (wslToWindows) {
    const targetUrl = wslPathToWindowsFileUrl(
      resolveWindowsPiEntryPath(projectRootDir),
      hostDistro,
      mntRoot,
    );
    if (!installed) {
      canLiveConnect = false;
    } else if (liveConnectionKind === 'unmanaged') {
      canLiveConnect = false;
      liveNote =
        'Windows Pi already has an unmanaged extension or Pi package install; edit or remove it directly.';
    } else if (!targetUrl) {
      canLiveConnect = false;
      liveNote =
        'WSL_DISTRO_NAME is unavailable; cannot build a \\\\wsl.localhost extension path for Windows Pi.';
    } else {
      canLiveConnect = true;
      liveNote = pi.connected
        ? 'Connected via Windows .pi/agent/extensions/context-loom.ts (loads over \\\\wsl.localhost and routes to 127.0.0.1).'
        : 'Installs a managed extension shim into Windows .pi/agent/extensions/context-loom.ts routing to WSL Context Loom over 127.0.0.1.';
    }
  } else if (hostKind === 'windows' && peer.kind === 'wsl' && installed) {
    liveNote =
      'Windows -> WSL live capture requires WSL networkingMode=mirrored; use History Sync for zero-config inspection.';
  }

  return {
    id: 'pi',
    name: 'Pi',
    installed,
    configDir,
    sessionRoots,
    existingSessionRoots,
    canHistorySync: installed,
    historySyncEnabled,
    canLiveConnect,
    liveConnected: pi.connected,
    liveConnectionKind,
    ...(liveNote ? { liveNote } : {}),
  };
}

function detectPeerOpenClaw(
  peer: PeerEnvironment,
  hostKind: HostEnvironmentKind,
  hostDistro: string | undefined,
  extraRoots: string[] | undefined,
  projectRootDir: string,
  mntRoot: string,
): PeerAgentStatus {
  const configDir = join(peer.homeDir, '.openclaw');
  const openclaw = detectOpenClawIntegration({
    openclawStateDir: configDir,
    env: {},
    platform: peer.kind === 'windows' ? 'win32' : 'linux',
  });
  const installed = openclaw.installed;
  const existingSessionRoots = existsSync(configDir) ? [configDir] : [];
  const sessionRoots = [configDir];
  const historySyncEnabled = hasAnyRootEnabled(sessionRoots, extraRoots);
  const wslToWindows = hostKind === 'wsl' && peer.kind === 'windows';

  let liveConnectionKind: PeerAgentLiveKind = 'none';
  if (openclaw.connected) {
    liveConnectionKind = openclaw.connectionKind === 'managed-shim' ? 'managed' : 'unmanaged';
  }

  let canLiveConnect = false;
  let liveNote: string | undefined;
  if (wslToWindows) {
    const winPluginPath = wslPathToWindowsPath(resolve(projectRootDir), hostDistro, mntRoot);
    if (!installed) {
      canLiveConnect = false;
    } else if (liveConnectionKind === 'unmanaged') {
      canLiveConnect = false;
      liveNote =
        'Context Loom is installed via Windows OpenClaw plugin management; uninstall it from Windows OpenClaw directly.';
    } else if (!winPluginPath) {
      canLiveConnect = false;
      liveNote =
        'WSL_DISTRO_NAME is unavailable; cannot build a \\\\wsl.localhost plugin path for Windows OpenClaw.';
    } else {
      canLiveConnect = true;
      liveNote = openclaw.connected
        ? 'Connected via Windows .openclaw/openclaw.json (autoStart disabled, routed to WSL Loom over 127.0.0.1).'
        : 'Updates Windows .openclaw/openclaw.json with plugins.load.paths (\\\\wsl.localhost) and routes live capture to WSL Loom over 127.0.0.1.';
    }
  } else if (hostKind === 'windows' && peer.kind === 'wsl' && installed) {
    liveNote =
      'Windows -> WSL live capture requires WSL networkingMode=mirrored; use History Sync for zero-config inspection.';
  }

  return {
    id: 'openclaw',
    name: 'OpenClaw',
    installed,
    configDir,
    sessionRoots,
    existingSessionRoots,
    canHistorySync: installed,
    historySyncEnabled,
    canLiveConnect,
    liveConnected: openclaw.connected,
    liveConnectionKind,
    ...(liveNote ? { liveNote } : {}),
  };
}

function detectPeerDsh(peer: PeerEnvironment, extraRoots: string[] | undefined): PeerAgentStatus {
  const configDir = join(peer.homeDir, '.dsh');
  const sessionRoot = join(configDir, 'sessions');
  const installed = existsSync(configDir) || existsSync(sessionRoot);
  const existingSessionRoots = existsSync(sessionRoot) ? [sessionRoot] : [];
  const sessionRoots = [sessionRoot];
  const historySyncEnabled = hasAnyRootEnabled(sessionRoots, extraRoots);

  return {
    id: 'dsh',
    name: 'DeepSeek Harness (DSH)',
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
            'Cross-environment DSH supports read-only History Sync; install context-loom inside Windows DSH Plugins for live capture.',
        }
      : {}),
  };
}

export function detectPeerAgents(
  peer: PeerEnvironment,
  options: {
    hostKind: HostEnvironmentKind;
    hostDistro?: string;
    projectRootDir?: string;
    mntRoot?: string;
    extraRoots?: Partial<Record<CrossEnvAgentId, string[]>>;
  },
): PeerAgentStatus[] {
  const extraRoots = options.extraRoots ?? {};
  const rootDir = resolve(options.projectRootDir ?? projectRoot);
  const mntRoot = options.mntRoot ?? '/mnt';
  return [
    detectPeerCodex(peer, options.hostKind, extraRoots.codex),
    detectPeerAntigravity(peer, options.hostKind, extraRoots.antigravity),
    detectPeerPi(peer, options.hostKind, options.hostDistro, extraRoots.pi, rootDir, mntRoot),
    detectPeerDsh(peer, extraRoots.dsh),
    detectPeerOpenClaw(
      peer,
      options.hostKind,
      options.hostDistro,
      extraRoots.openclaw,
      rootDir,
      mntRoot,
    ),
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
      ...(host.distro ? { hostDistro: host.distro } : {}),
      ...(options.projectRootDir ? { projectRootDir: options.projectRootDir } : {}),
      ...(options.mntRoot ? { mntRoot: options.mntRoot } : {}),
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

export interface ToggleCrossEnvLiveRequest {
  environmentId: string;
  agent: CrossEnvAgentId;
  enabled: boolean;
}

export interface ToggleCrossEnvLiveOptions extends CrossEnvDetectionOptions {
  loomBaseUrl?: string;
  projectRootDir?: string;
}

export interface ToggleCrossEnvLiveResult {
  environment: PeerEnvironmentStatus;
  agent: PeerAgentStatus;
  message: string;
}

const activeCrossEnvToggles = new Set<string>();

export async function toggleCrossEnvLiveIntegration(
  request: ToggleCrossEnvLiveRequest,
  options: ToggleCrossEnvLiveOptions = {},
): Promise<ToggleCrossEnvLiveResult> {
  const lockKey = `${request.environmentId}:${request.agent}:live`;
  if (activeCrossEnvToggles.has(lockKey)) {
    throw new AgentToggleError(
      `Another cross-environment live toggle is already running for ${request.agent}`,
      409,
    );
  }
  activeCrossEnvToggles.add(lockKey);
  try {
    const detected = await detectCrossEnvIntegrations(options);
    if (!detected.supported) {
      throw new AgentToggleError(
        'Cross-environment live integration is only available when running inside WSL targeting the Windows host.',
        400,
      );
    }
    const targetEnv = detected.environments.find((env) => env.id === request.environmentId);
    if (!targetEnv) {
      throw new AgentToggleError(`Peer environment not found: ${request.environmentId}`, 404);
    }
    if (detected.hostKind !== 'wsl' || targetEnv.kind !== 'windows') {
      throw new AgentToggleError(
        'Live capture from Windows to WSL is disabled by default because WSL NAT mode blocks 127.0.0.1 loopback from WSL to Windows unless networkingMode=mirrored is enabled. Use History Sync instead.',
        400,
      );
    }
    if (
      request.agent !== 'codex' &&
      request.agent !== 'antigravity' &&
      request.agent !== 'pi' &&
      request.agent !== 'openclaw'
    ) {
      throw new AgentToggleError(
        `Live cross-environment integration is supported for Codex, Antigravity, Pi, and OpenClaw; use History Sync for ${request.agent}.`,
        400,
      );
    }
    const targetAgent = targetEnv.agents.find((a) => a.id === request.agent);
    if (!targetAgent) {
      throw new AgentToggleError(`Agent not found: ${request.agent}`, 404);
    }

    const loomBaseUrl = options.loomBaseUrl?.trim() || 'http://127.0.0.1:18900';
    const rootDir = resolve(options.projectRootDir ?? projectRoot);
    const mntRoot = options.mntRoot ?? '/mnt';
    let message: string;

    if (request.agent === 'codex') {
      if (request.enabled) {
        if (!targetAgent.installed) {
          throw new AgentToggleError(
            `Windows Codex was not detected under ${targetAgent.configDir}`,
            400,
          );
        }
        if (targetAgent.liveConnectionKind === 'unmanaged') {
          throw new AgentToggleError(
            targetAgent.liveNote ??
              'Windows Codex config.toml manually points to Context Loom; edit it directly.',
            409,
          );
        }
        if (targetAgent.externalProxy) {
          throw new AgentToggleError(
            targetAgent.liveNote ??
              `Windows Codex config.toml is already routed through another local proxy (${targetAgent.externalProxy.url}); refusing to overwrite it.`,
            409,
          );
        }
        installManagedCodexIntegration({
          codexHome: targetAgent.configDir,
          loomBaseUrl,
          projectRootDir: rootDir,
          env: {},
          skipSessionStartHook: true,
        });
        message =
          'Connected Windows Codex (Desktop & CLI) via .codex/config.toml using WSL 127.0.0.1 localhost forwarding. Restart Windows Codex to apply.';
      } else {
        if (targetAgent.liveConnectionKind === 'unmanaged') {
          throw new AgentToggleError(
            'Windows Codex config.toml is manually configured; edit it directly to disconnect.',
            409,
          );
        }
        const outcome = uninstallManagedCodexIntegration(targetAgent.configDir);
        message = outcome.warning
          ? `Disconnected Windows Codex (${outcome.warning})`
          : 'Disconnected Windows Codex and restored .codex/config.toml. Restart Windows Codex to apply.';
      }
    } else if (request.agent === 'antigravity') {
      const geminiBase = join(targetEnv.homeDir, '.gemini');
      const brainDirs = [
        join(geminiBase, 'antigravity-cli', 'brain'),
        join(geminiBase, 'antigravity', 'brain'),
        join(geminiBase, 'antigravity-ide', 'brain'),
      ];
      const toggled = await toggleAgentIntegration(
        { agent: 'antigravity', enabled: request.enabled },
        {
          antigravityConfigDir: targetAgent.configDir,
          antigravityBrainDirs: brainDirs,
          env: {},
          platform: 'win32',
          projectRootDir: rootDir,
        },
      );
      message = request.enabled
        ? 'Connected Windows Antigravity via managed hook plugin (.gemini/config/plugins/context-loom). New turns will notify Context Loom over 127.0.0.1.'
        : toggled.message;
    } else if (request.agent === 'pi') {
      if (request.enabled) {
        if (!targetAgent.installed) {
          throw new AgentToggleError(
            `Windows Pi was not detected under ${targetAgent.configDir}`,
            400,
          );
        }
        if (targetAgent.liveConnectionKind === 'unmanaged') {
          throw new AgentToggleError(
            targetAgent.liveNote ??
              'Windows Pi already has an unmanaged extension or Pi package install.',
            409,
          );
        }
        const targetUrl = wslPathToWindowsFileUrl(
          resolveWindowsPiEntryPath(rootDir),
          detected.hostDistro,
          mntRoot,
        );
        if (!targetUrl) {
          throw new AgentToggleError(
            'Cannot resolve a Windows-accessible \\\\wsl.localhost URL for the Pi extension (WSL_DISTRO_NAME missing).',
            400,
          );
        }
        installWindowsPiShim(targetAgent.configDir, targetUrl);
        message =
          'Connected Windows Pi via managed extension shim (.pi/agent/extensions/context-loom.ts). Restart Windows Pi or run /reload to apply.';
      } else {
        if (targetAgent.liveConnectionKind === 'unmanaged') {
          throw new AgentToggleError(
            targetAgent.liveNote ??
              'Windows Pi extension is unmanaged; remove it directly on Windows.',
            409,
          );
        }
        try {
          await uninstallPi(targetAgent.configDir);
        } catch (error) {
          throw new AgentToggleError(
            error instanceof Error ? error.message : 'Failed to disconnect Windows Pi extension',
            409,
          );
        }
        message =
          'Disconnected managed Windows Pi extension shim. Restart Windows Pi or run /reload to unload.';
      }
    } else {
      if (request.enabled) {
        if (!targetAgent.installed) {
          throw new AgentToggleError(
            `Windows OpenClaw was not detected under ${targetAgent.configDir}`,
            400,
          );
        }
        if (targetAgent.liveConnectionKind === 'unmanaged') {
          throw new AgentToggleError(
            targetAgent.liveNote ??
              'Windows OpenClaw plugin is managed externally; uninstall it directly on Windows.',
            409,
          );
        }
        const winPluginPath = wslPathToWindowsPath(rootDir, detected.hostDistro, mntRoot);
        if (!winPluginPath) {
          throw new AgentToggleError(
            'Cannot resolve a Windows-accessible \\\\wsl.localhost path for OpenClaw (WSL_DISTRO_NAME missing).',
            400,
          );
        }
        installWindowsOpenClawIntegration({
          stateDir: targetAgent.configDir,
          winPluginPath,
          loomBaseUrl,
        });
        message =
          'Connected Windows OpenClaw via openclaw.json (\\\\wsl.localhost plugin path, routed to WSL Context Loom over 127.0.0.1). Reload or restart Windows OpenClaw Gateway to activate.';
      } else {
        if (targetAgent.liveConnectionKind === 'unmanaged') {
          throw new AgentToggleError(
            targetAgent.liveNote ??
              'Windows OpenClaw plugin is managed externally; remove it directly on Windows.',
            409,
          );
        }
        uninstallWindowsOpenClawIntegration(targetAgent.configDir);
        message =
          'Disconnected managed Windows OpenClaw plugin from openclaw.json. Reload or restart Windows OpenClaw Gateway to unload.';
      }
    }

    const refreshedAgents = detectPeerAgents(targetEnv, {
      hostKind: detected.hostKind,
      ...(detected.hostDistro ? { hostDistro: detected.hostDistro } : {}),
      projectRootDir: rootDir,
      mntRoot,
      ...(options.extraRoots ? { extraRoots: options.extraRoots } : {}),
    });
    const updatedEnv: PeerEnvironmentStatus = {
      ...targetEnv,
      agents: refreshedAgents,
    };
    const updatedAgent = refreshedAgents.find((a) => a.id === request.agent);
    if (!updatedAgent) {
      throw new AgentToggleError(`Failed to refresh agent status for ${request.agent}`, 500);
    }
    return {
      environment: updatedEnv,
      agent: updatedAgent,
      message,
    };
  } finally {
    activeCrossEnvToggles.delete(lockKey);
  }
}
