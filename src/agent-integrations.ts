import { spawn } from 'node:child_process';
import {
  accessSync,
  type BigIntStats,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { unwrapProxyUrl } from './agent-registry.ts';
import { defaultAntigravityBrainRoots, getAntigravityConfigDir } from './antigravity-history.ts';
import {
  detectCodexDefaultUpstream,
  detectCodexExternalLoopbackProxy,
  type ExternalLoopbackProxyInfo,
  getCodexConfigPath,
  getCodexHomeDir,
  installManagedCodexIntegration,
  parseCodexConfigRouting,
  readManagedCodexState,
  uninstallManagedCodexIntegration,
} from './codex-config.ts';
import { ensureHermesAuthToken, readHermesAuthToken } from './hermes-auth.ts';
import { getHermesHomeDir } from './hermes-history.ts';
import { getPiAgentDir, installPi, uninstallPi } from './install.ts';
import { getOpenClawStateDir } from './openclaw-history.ts';
import { getOpenCodeConfigDir, getOpenCodeDataDir } from './opencode-history.ts';
import { projectRoot, runtimeModulePath } from './runtime-paths.ts';
import { configuredDataDir } from './service.ts';

export class AgentToggleError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'AgentToggleError';
    this.statusCode = statusCode;
  }
}

export type AgentId = 'pi' | 'dsh' | 'hermes' | 'opencode' | 'codex' | 'openclaw' | 'antigravity';

export type AgentConnectionKind =
  | 'managed-shim'
  | 'pi-package'
  | 'dsh-bundle'
  | 'hermes-plugin'
  | 'opencode-plugin'
  | 'openclaw-plugin'
  | 'antigravity-plugin'
  | 'codex-config'
  | 'unmanaged-file'
  | 'none';

export interface DshProfileIntegrationStatus {
  name: string;
  dir: string;
  initialized: boolean;
  connected: boolean;
  installedDependency: boolean;
  desktopManaged?: boolean;
  dependencySpec?: string;
}

export interface HermesIntegrationDetails {
  paired: boolean;
  pairCommand: string;
  contextEditEnabled: boolean;
}

export interface AgentIntegrationStatus {
  id: AgentId;
  name: string;
  installed: boolean;
  binaryPath: string | null;
  configDir: string;
  configDirExists: boolean;
  connected: boolean;
  connectionKind: AgentConnectionKind;
  canToggle: boolean;
  note?: string;
  installCommand: string;
  uninstallCommand: string;
  profiles?: DshProfileIntegrationStatus[];
  hermes?: HermesIntegrationDetails;
  externalProxy?: ExternalLoopbackProxyInfo;
}

export interface AgentDetectionOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  dataDir?: string;
  hermesAuthToken?: string;
  piAgentDir?: string;
  dshHomeDir?: string;
  hermesHomeDir?: string;
  opencodeConfigDir?: string;
  opencodeDataDir?: string;
  codexHomeDir?: string;
  openclawStateDir?: string;
  openclawPluginDir?: string;
  antigravityConfigDir?: string;
  antigravityBrainDirs?: string[];
  loomBaseUrl?: string;
  projectRootDir?: string;
  extensionFile?: string;
  opencodeExtensionFile?: string;
  runCommand?: (
    binaryPath: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

const MANAGED_PI_MARKER = '// Managed by Context Loom';
const MANAGED_OPENCODE_MARKER = '// Managed by Context Loom';
const SAFE_OPEN_FLAGS = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const MANAGED_HERMES_MARKER_FILE = '.context-loom-managed';
const MANAGED_ANTIGRAVITY_MARKER_FILE = '.context-loom-managed';
const MANAGED_OPENCLAW_STATE_FILE = '.context-loom-managed.json';
const OPENCLAW_PLUGIN_ID = 'context-loom';
const HERMES_PLUGIN_NAME = 'context-loom';
const ANTIGRAVITY_PLUGIN_NAME = 'context-loom';
const HERMES_PLUGIN_FILES = [
  'plugin.yaml',
  '__init__.py',
  '_client.py',
  '_state.py',
  'README.md',
] as const;
const ANTIGRAVITY_PLUGIN_FILES = [
  'plugin.json',
  'hooks.json',
  'hook.mjs',
  'README.md',
  'assets/logo.svg',
] as const;
const ANTIGRAVITY_LEGACY_SKILL_NAME = 'loom';
const VALID_PROFILE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const RESERVED_DSH_PROFILE_DIRS = new Set(['node_modules']);

export function getDshHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.DSH_HOME?.trim();
  if (fromEnv) {
    return resolve(fromEnv.replace(/^~(?=$|[\\/])/u, homedir()));
  }
  return join(homedir(), '.dsh');
}

function getEffectivePiAgentDir(env: NodeJS.ProcessEnv): string {
  const fromEnv = env.PI_CODING_AGENT_DIR?.trim();
  if (fromEnv) {
    return resolve(fromEnv.replace(/^~(?=$|[\\/])/u, homedir()));
  }
  return env === process.env ? getPiAgentDir() : join(homedir(), '.pi', 'agent');
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findExecutableOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const rawPath = env.PATH ?? env.Path ?? '';
  if (!rawPath) return null;
  const pathSep = platform === 'win32' ? ';' : delimiter;
  const dirs = rawPath
    .split(pathSep)
    .map((entry) => entry.trim().replace(/^"(.*)"$/u, '$1'))
    .filter(Boolean);
  const extensions =
    platform === 'win32'
      ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .map((ext) => ext.trim())
          .filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const ext of extensions) {
      if (platform === 'win32' && ext) {
        const lowerCandidate = join(dir, `${name}${ext.toLowerCase()}`);
        if (isExecutableFile(lowerCandidate, platform)) return lowerCandidate;
        const rawCandidate = join(dir, `${name}${ext}`);
        if (rawCandidate !== lowerCandidate && isExecutableFile(rawCandidate, platform)) {
          return rawCandidate;
        }
        continue;
      }
      const candidate = join(dir, ext ? `${name}${ext}` : name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function hasPiPackageInstalled(agentDir: string): boolean {
  const npmPkg = join(agentDir, 'npm', 'node_modules', 'context-loom', 'package.json');
  if (existsSync(npmPkg)) return true;
  const settings = readJsonObject(join(agentDir, 'settings.json'));
  const packages = settings?.packages;
  if (!Array.isArray(packages)) return false;
  for (const entry of packages) {
    const raw =
      typeof entry === 'string'
        ? entry
        : entry &&
            typeof entry === 'object' &&
            typeof (entry as { source?: unknown }).source === 'string'
          ? (entry as { source: string }).source
          : '';
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (
      /^npm:context-loom(?:@|$)/iu.test(trimmed) ||
      /(?:^|[\\/])context-loom(?:[\\/]?$)/iu.test(trimmed)
    ) {
      return true;
    }
  }
  return false;
}

export function detectPiIntegration(options: AgentDetectionOptions = {}): AgentIntegrationStatus {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const binaryPath = findExecutableOnPath('pi', env, platform);
  const configDir = options.piAgentDir ? resolve(options.piAgentDir) : getEffectivePiAgentDir(env);
  const configDirExists = existsSync(configDir);
  const installed = Boolean(binaryPath || configDirExists);

  const shimPath = join(configDir, 'extensions', 'context-loom.ts');
  const shimStat = lstatSync(shimPath, { throwIfNoEntry: false });
  let connectionKind: AgentConnectionKind = 'none';
  let connected = false;
  let canToggle = true;
  let note: string | undefined;

  if (shimStat) {
    let firstLine = '';
    if (shimStat.isFile()) {
      try {
        firstLine = readFileSync(shimPath, 'utf8').split(/\r?\n/u, 1)[0] ?? '';
      } catch {
        // Unreadable shim is treated as unmanaged so Loom never clobbers it.
      }
    }
    if (shimStat.isFile() && firstLine === MANAGED_PI_MARKER) {
      connectionKind = 'managed-shim';
      connected = true;
      canToggle = true;
    } else {
      connectionKind = 'unmanaged-file';
      connected = true;
      canToggle = false;
      note = `Found an unmanaged extension entry at ${shimPath}; edit or remove it manually.`;
    }
  } else if (hasPiPackageInstalled(configDir)) {
    connectionKind = 'pi-package';
    connected = true;
    canToggle = false;
    note = 'Managed by Pi package manager. Run "pi remove npm:context-loom" to uninstall.';
  } else if (!installed) {
    canToggle = false;
    note = 'Pi was not detected on PATH or under ~/.pi/agent.';
  }

  return {
    id: 'pi',
    name: 'Pi',
    installed,
    binaryPath,
    configDir,
    configDirExists,
    connected,
    connectionKind,
    canToggle,
    ...(note ? { note } : {}),
    installCommand: 'pi install npm:context-loom',
    uninstallCommand: 'pi remove npm:context-loom',
  };
}

function readDshProfileStatus(name: string, profilesDir: string): DshProfileIntegrationStatus {
  const dir = join(profilesDir, name);
  const pkgPath = join(dir, 'package.json');
  const pkg = existsSync(pkgPath) ? readJsonObject(pkgPath) : null;
  const dshField =
    pkg?.dsh && typeof pkg.dsh === 'object' && !Array.isArray(pkg.dsh)
      ? (pkg.dsh as Record<string, unknown>)
      : null;
  const profileField =
    dshField?.profile && typeof dshField.profile === 'object' && !Array.isArray(dshField.profile)
      ? (dshField.profile as Record<string, unknown>)
      : null;
  const bundles = Array.isArray(profileField?.bundles) ? profileField.bundles : [];
  const deps =
    pkg?.dependencies && typeof pkg.dependencies === 'object' && !Array.isArray(pkg.dependencies)
      ? (pkg.dependencies as Record<string, unknown>)
      : null;
  const depSpec = typeof deps?.['context-loom'] === 'string' ? deps['context-loom'] : undefined;
  return {
    name,
    dir,
    initialized: pkg !== null,
    connected: bundles.includes('context-loom'),
    installedDependency: depSpec !== undefined,
    ...(name === 'desktop' ? { desktopManaged: true } : {}),
    ...(depSpec !== undefined ? { dependencySpec: depSpec } : {}),
  };
}

export function detectDshIntegration(options: AgentDetectionOptions = {}): AgentIntegrationStatus {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const binaryPath = findExecutableOnPath('dsh', env, platform);
  const configDir = options.dshHomeDir ? resolve(options.dshHomeDir) : getDshHomeDir(env);
  const configDirExists = existsSync(configDir);
  const installed = Boolean(binaryPath || configDirExists);

  const profilesDir = join(configDir, 'profiles');
  const discoveredNames = new Set<string>();
  if (existsSync(profilesDir)) {
    try {
      for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        if (RESERVED_DSH_PROFILE_DIRS.has(entry.name)) continue;
        if (!VALID_PROFILE_NAME.test(entry.name)) continue;
        // Real DSH profiles always contain a package.json; skip helper/hoisted folders.
        if (!existsSync(join(profilesDir, entry.name, 'package.json'))) continue;
        discoveredNames.add(entry.name);
      }
    } catch {
      // Unreadable profiles directory degrades cleanly to default target list.
    }
  }
  // Always offer the default `web` profile when DSH is installed so users can connect before first boot.
  if (installed) discoveredNames.add('web');

  const orderedNames = [...discoveredNames].sort((a, b) => {
    if (a === 'web') return -1;
    if (b === 'web') return 1;
    if (a === 'desktop') return 1;
    if (b === 'desktop') return -1;
    return a.localeCompare(b);
  });
  const profiles = orderedNames.map((name) => readDshProfileStatus(name, profilesDir));
  const connected = profiles.some((profile) => profile.connected);
  const canToggle = Boolean(binaryPath);

  let note: string | undefined;
  if (!installed) {
    note = 'DeepSeek Harness (dsh) was not detected on PATH or under ~/.dsh.';
  } else if (!binaryPath) {
    note =
      'Found ~/.dsh data directory, but the "dsh" CLI is not on PATH. Add dsh to PATH or install via the DSH Plugins page.';
  }

  return {
    id: 'dsh',
    name: 'DeepSeek Harness (DSH)',
    installed,
    binaryPath,
    configDir,
    configDirExists,
    connected,
    connectionKind: connected ? 'dsh-bundle' : 'none',
    canToggle,
    ...(note ? { note } : {}),
    installCommand: 'dsh plugin --profile web add context-loom',
    uninstallCommand: 'dsh plugin --profile web remove context-loom',
    profiles,
  };
}

function parseYamlStringListSection(
  rawYaml: string,
  topKey: string,
  subKey: string,
): string[] | null {
  const lines = rawYaml.split(/\r?\n/u);
  let inTop = false;
  let topIndent = 0;
  let childIndent: number | null = null;
  let inSub = false;
  let subIndent = 0;
  let found = false;
  const items: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (!inTop) {
      if (indent === 0 && new RegExp(`^${topKey}\\s*:(?:\\s|$)`).test(trimmed)) {
        inTop = true;
        topIndent = indent;
      }
      continue;
    }

    if (indent <= topIndent) {
      break;
    }

    if (inSub) {
      if (indent <= subIndent && !trimmed.startsWith('-')) {
        break;
      }
      if (trimmed.startsWith('-')) {
        const val = trimmed
          .slice(1)
          .replace(/\s+#.*$/u, '')
          .trim()
          .replace(/^['"]|['"]$/gu, '');
        if (val) items.push(val);
        continue;
      }
      continue;
    }

    if (childIndent === null) {
      childIndent = indent;
    } else if (indent < childIndent) {
      childIndent = indent;
    }
    if (indent !== childIndent) {
      continue;
    }

    const subMatch = new RegExp(`^${subKey}\\s*:(.*)$`).exec(trimmed);
    if (subMatch) {
      found = true;
      const rest = (subMatch[1] ?? '').replace(/\s+#.*$/u, '').trim();
      if (rest.startsWith('[') && rest.endsWith(']')) {
        const inner = rest.slice(1, -1).trim();
        if (inner) {
          for (const part of inner.split(',')) {
            const val = part.trim().replace(/^['"]|['"]$/gu, '');
            if (val) items.push(val);
          }
        }
        return items;
      }
      if (rest === '[]') return [];
      inSub = true;
      subIndent = indent;
    }
  }
  return found ? items : null;
}

export function isHermesPluginEnabledInConfig(
  configYaml: string,
  pluginName = HERMES_PLUGIN_NAME,
): boolean {
  const disabled = parseYamlStringListSection(configYaml, 'plugins', 'disabled') ?? [];
  if (disabled.includes(pluginName)) return false;
  const enabled = parseYamlStringListSection(configYaml, 'plugins', 'enabled');
  return Array.isArray(enabled) && enabled.includes(pluginName);
}

/**
 * Read a scalar boolean under `plugins.entries.<pluginName>.settings.<settingKey>` in
 * `~/.hermes/config.yaml` without adding a YAML dependency.
 */
export function readHermesPluginBoolSetting(
  configYaml: string,
  pluginName: string,
  settingKey: string,
  fallback = false,
): boolean {
  const path = ['plugins', 'entries', pluginName, 'settings', settingKey];
  const stack: Array<{ indent: number; key: string }> = [];
  for (const rawLine of configYaml.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('-')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (!top || indent > top.indent) break;
      stack.pop();
    }
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const rawKey = trimmed
      .slice(0, colonIdx)
      .trim()
      .replace(/^['"]|['"]$/gu, '');
    const rest = trimmed
      .slice(colonIdx + 1)
      .replace(/\s+#.*$/u, '')
      .trim();
    const depth = stack.length;
    if (depth < path.length && rawKey === path[depth]) {
      if (depth === path.length - 1) {
        const val = rest.replace(/^['"]|['"]$/gu, '').toLowerCase();
        if (val === 'true' || val === 'yes' || val === '1') return true;
        if (val === 'false' || val === 'no' || val === '0') return false;
        return fallback;
      }
      if (!rest) {
        stack.push({ indent, key: rawKey });
      }
    }
  }
  return fallback;
}

function readEnvFileKey(filePath: string, key: string): string | null {
  if (!existsSync(filePath)) return null;
  let content: string;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  let found: string | null = null;
  const lineRe = new RegExp(`^(?:export\\s+)?${key}\\s*=(.*)$`, 'u');
  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = lineRe.exec(trimmed);
    if (!match) continue;
    let value = (match[1] ?? '').trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/u, '').trim();
    }
    if (value) found = value;
  }
  return found;
}

export function detectHermesIntegration(
  options: AgentDetectionOptions = {},
): AgentIntegrationStatus {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const binaryPath = findExecutableOnPath('hermes', env, platform);
  const configDir = options.hermesHomeDir
    ? resolve(options.hermesHomeDir)
    : getHermesHomeDir(env, platform);
  const configDirExists = existsSync(configDir);
  const installed = Boolean(binaryPath || configDirExists);

  const pluginDir = join(configDir, 'plugins', HERMES_PLUGIN_NAME);
  const manifestPath = join(pluginDir, 'plugin.yaml');
  const pluginInstalled = existsSync(manifestPath);
  const managedInstall = existsSync(join(pluginDir, MANAGED_HERMES_MARKER_FILE));

  let enabledInConfig = false;
  let contextEditEnabled = false;
  const configPath = join(configDir, 'config.yaml');
  if (existsSync(configPath)) {
    try {
      const rawYaml = readFileSync(configPath, 'utf8');
      enabledInConfig = isHermesPluginEnabledInConfig(rawYaml);
      contextEditEnabled = readHermesPluginBoolSetting(
        rawYaml,
        HERMES_PLUGIN_NAME,
        'enable_context_edit',
        false,
      );
    } catch {
      enabledInConfig = false;
      contextEditEnabled = false;
    }
  }

  const loomToken =
    options.hermesAuthToken ?? (options.dataDir ? readHermesAuthToken(options.dataDir, env) : null);
  const hermesToken =
    readEnvFileKey(join(configDir, '.env'), 'LOOM_AUTH_TOKEN') ??
    env.LOOM_AUTH_TOKEN?.trim() ??
    null;
  const paired = Boolean(loomToken && hermesToken && hermesToken === loomToken);

  const connected = pluginInstalled && enabledInConfig;
  const canToggle = Boolean(binaryPath);

  let note: string | undefined;
  if (!installed) {
    note = 'Hermes Agent ("hermes") was not detected on PATH or under ~/.hermes.';
  } else if (!binaryPath) {
    note =
      'Found ~/.hermes data directory, but the "hermes" CLI is not on PATH. Add hermes to PATH to toggle the plugin automatically.';
  } else if (pluginInstalled && !enabledInConfig) {
    note =
      'Context Loom plugin is installed under ~/.hermes/plugins/context-loom but currently disabled. Click Connect or run "hermes plugins enable context-loom".';
  } else if (connected && !managedInstall) {
    note =
      loomToken && !paired
        ? 'Installed via Hermes Marketplace / manual install (not yet paired with this local Context Loom server). Disconnecting disables the plugin without deleting its directory.'
        : 'Installed via Hermes Marketplace / manual install. Disconnecting disables the plugin without deleting its directory.';
  } else if (connected && loomToken && !paired) {
    note =
      'Hermes plugin is enabled but not yet paired with this local Context Loom server. Click Pair below or run "loom pair hermes" to enable authenticated capture.';
  }

  return {
    id: 'hermes',
    name: 'Hermes Agent',
    installed,
    binaryPath,
    configDir,
    configDirExists,
    connected,
    connectionKind: connected ? 'hermes-plugin' : 'none',
    canToggle,
    ...(note ? { note } : {}),
    installCommand: 'hermes plugins install context-loom --enable',
    uninstallCommand: 'hermes plugins remove context-loom',
    ...(installed
      ? {
          hermes: {
            paired,
            pairCommand: loomToken ? `hermes loom --pair ${loomToken}` : 'loom pair hermes',
            contextEditEnabled,
          },
        }
      : {}),
  };
}

function stripJsonCommentsAndTrailingCommas(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/,\s*([}\]])/gu, '$1');
}

function readJsoncObject(filePath: string): Record<string, unknown> | null {
  try {
    const text = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(text)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function matchesOpenCodeLoomSpec(spec: string): boolean {
  const trimmed = spec.trim();
  if (!trimmed) return false;
  return (
    /^context-loom(?:@|$)/iu.test(trimmed) || /(?:^|[\\/])context-loom(?:[\\/]?$)/iu.test(trimmed)
  );
}

function hasOpenCodePluginConfigured(configDir: string): boolean {
  let enabled = false;
  for (const filename of ['opencode.json', 'opencode.jsonc']) {
    const filepath = join(configDir, filename);
    if (!existsSync(filepath)) continue;
    const obj = readJsoncObject(filepath);
    if (!obj) continue;
    const lists = [obj.plugin, obj.plugins];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (typeof entry === 'string') {
          const trimmed = entry.trim();
          if (trimmed === '-context-loom' || trimmed === '-*') {
            enabled = false;
          } else if (!trimmed.startsWith('-') && matchesOpenCodeLoomSpec(trimmed)) {
            enabled = true;
          }
        } else if (Array.isArray(entry) && typeof entry[0] === 'string') {
          if (matchesOpenCodeLoomSpec(entry[0])) enabled = true;
        } else if (
          entry &&
          typeof entry === 'object' &&
          typeof (entry as { package?: unknown }).package === 'string'
        ) {
          if (matchesOpenCodeLoomSpec((entry as { package: string }).package)) enabled = true;
        }
      }
    }
  }
  return enabled;
}

function sameBigIntFile(before: BigIntStats, after: BigIntStats | undefined): boolean {
  return (
    after?.isFile() === true &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

function installManagedOpenCodeShim(extensionFile: string, configDir: string): string {
  const extensionPath = resolve(extensionFile);
  if (!existsSync(extensionPath) || !statSync(extensionPath).isFile()) {
    throw new Error(`OpenCode plugin file not found: ${extensionPath}`);
  }
  const target = join(resolve(configDir), 'plugins', 'context-loom.js');
  const content = `${MANAGED_OPENCODE_MARKER}\nexport { default } from ${JSON.stringify(pathToFileURL(extensionPath).href)};\n`;
  mkdirSync(dirname(target), { recursive: true });
  try {
    writeFileSync(target, content, { flag: 'wx' });
    return target;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }

  const refuse = () => new Error(`Refusing to overwrite unmanaged or replaced file: ${target}`);
  const original = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!original?.isFile()) throw refuse();
  const reader = openSync(target, constants.O_RDONLY | SAFE_OPEN_FLAGS);
  try {
    if (!sameBigIntFile(original, fstatSync(reader, { bigint: true }))) throw refuse();
    const existing = readFileSync(reader, 'utf8');
    const firstLine = existing.split(/\r?\n/u, 1)[0] ?? '';
    if (
      firstLine !== MANAGED_OPENCODE_MARKER ||
      !sameBigIntFile(original, lstatSync(target, { bigint: true, throwIfNoEntry: false }))
    ) {
      throw refuse();
    }
    if (existing === content) return target;
    const writer = openSync(target, constants.O_WRONLY | SAFE_OPEN_FLAGS);
    try {
      if (
        !sameBigIntFile(original, fstatSync(writer, { bigint: true })) ||
        !sameBigIntFile(original, lstatSync(target, { bigint: true, throwIfNoEntry: false }))
      ) {
        throw refuse();
      }
      writeFileSync(writer, content);
      ftruncateSync(writer, Buffer.byteLength(content));
    } finally {
      closeSync(writer);
    }
    return target;
  } finally {
    closeSync(reader);
  }
}

function uninstallManagedOpenCodeShim(configDir: string): boolean {
  const target = join(resolve(configDir), 'plugins', 'context-loom.js');
  const original = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!original) return false;
  const refuse = () => new Error(`Refusing to remove unmanaged file: ${target}`);
  if (!original.isFile()) throw refuse();
  let reader: number;
  try {
    reader = openSync(target, constants.O_RDONLY | SAFE_OPEN_FLAGS);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  try {
    if (!sameBigIntFile(original, fstatSync(reader, { bigint: true }))) throw refuse();
    const firstLine = readFileSync(reader, 'utf8').split(/\r?\n/u, 1)[0] ?? '';
    if (
      firstLine !== MANAGED_OPENCODE_MARKER ||
      !sameBigIntFile(original, lstatSync(target, { bigint: true, throwIfNoEntry: false }))
    ) {
      throw refuse();
    }
    unlinkSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  } finally {
    closeSync(reader);
  }
}

export function detectOpenCodeIntegration(
  options: AgentDetectionOptions = {},
): AgentIntegrationStatus {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const binaryPath = findExecutableOnPath('opencode', env, platform);
  const configDir = options.opencodeConfigDir
    ? resolve(options.opencodeConfigDir)
    : getOpenCodeConfigDir(env);
  const dataDir = options.opencodeDataDir
    ? resolve(options.opencodeDataDir)
    : getOpenCodeDataDir(env);
  const configDirExists = existsSync(configDir);
  const installed = Boolean(binaryPath || configDirExists || existsSync(dataDir));

  const managedShimPath = join(configDir, 'plugins', 'context-loom.js');
  const unmanagedCandidates = [
    join(configDir, 'plugins', 'context-loom.ts'),
    join(configDir, 'plugin', 'context-loom.js'),
    join(configDir, 'plugin', 'context-loom.ts'),
  ];
  const shimStat = lstatSync(managedShimPath, { throwIfNoEntry: false });
  let connectionKind: AgentConnectionKind = 'none';
  let connected = false;
  let canToggle = true;
  let note: string | undefined;

  if (shimStat) {
    let firstLine = '';
    if (shimStat.isFile()) {
      try {
        firstLine = readFileSync(managedShimPath, 'utf8').split(/\r?\n/u, 1)[0] ?? '';
      } catch {
        // Unreadable shim is treated as unmanaged so Loom never clobbers it.
      }
    }
    if (shimStat.isFile() && firstLine === MANAGED_OPENCODE_MARKER) {
      connectionKind = 'managed-shim';
      connected = true;
      canToggle = true;
    } else {
      connectionKind = 'unmanaged-file';
      connected = true;
      canToggle = false;
      note = `Found an unmanaged OpenCode plugin entry at ${managedShimPath}; edit or remove it manually.`;
    }
  } else {
    const unmanagedOther = unmanagedCandidates.find((candidate) =>
      Boolean(lstatSync(candidate, { throwIfNoEntry: false })),
    );
    if (unmanagedOther) {
      connectionKind = 'unmanaged-file';
      connected = true;
      canToggle = false;
      note = `Found an unmanaged OpenCode plugin entry at ${unmanagedOther}; edit or remove it manually.`;
    } else if (hasOpenCodePluginConfigured(configDir)) {
      connectionKind = 'opencode-plugin';
      connected = true;
      canToggle = false;
      note =
        'Managed by OpenCode configuration. Run "opencode plugin remove context-loom" to uninstall.';
    } else if (!installed) {
      canToggle = false;
      note = 'OpenCode was not detected on PATH or under ~/.config/opencode.';
    }
  }

  return {
    id: 'opencode',
    name: 'OpenCode',
    installed,
    binaryPath,
    configDir,
    configDirExists,
    connected,
    connectionKind,
    canToggle,
    ...(note ? { note } : {}),
    installCommand: 'opencode plugin add context-loom',
    uninstallCommand: 'opencode plugin remove context-loom',
  };
}

export function detectCodexIntegration(
  options: AgentDetectionOptions = {},
): AgentIntegrationStatus {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const configDir = options.codexHomeDir ? resolve(options.codexHomeDir) : getCodexHomeDir(env);
  const configDirExists = existsSync(configDir);
  const binaryPath = findExecutableOnPath('codex', env, platform);
  const installed = Boolean(binaryPath) || configDirExists;

  const configPath = getCodexConfigPath(configDir);
  let parsedConfig: ReturnType<typeof parseCodexConfigRouting> | undefined;
  if (existsSync(configPath)) {
    try {
      parsedConfig = parseCodexConfigRouting(readFileSync(configPath, 'utf8'));
    } catch {
      // Ignore unreadable config.toml.
    }
  }
  const managedState = readManagedCodexState(configDir);
  const activeUrl =
    parsedConfig?.modelProvider && parsedConfig.modelProvider !== 'openai'
      ? parsedConfig.providerBaseUrls[parsedConfig.modelProvider]
      : parsedConfig?.openaiBaseUrl;
  const unwrappedActive = activeUrl ? unwrapProxyUrl(activeUrl) : null;
  const pointsToLoom = unwrappedActive !== null;
  const externalProxy = !pointsToLoom ? detectCodexExternalLoopbackProxy(parsedConfig) : null;

  let connectionKind: AgentConnectionKind = 'none';
  let connected = false;
  let canToggle = installed;
  let note: string | undefined;

  if (managedState && pointsToLoom) {
    connectionKind = 'managed-shim';
    connected = true;
    canToggle = true;
  } else if (pointsToLoom) {
    connectionKind = 'codex-config';
    connected = true;
    canToggle = false;
    note = `Codex config.toml manually points to Context Loom (${configPath}); edit it manually to disconnect.`;
  } else if (!installed) {
    canToggle = false;
    note = 'Codex CLI was not detected on PATH or under ~/.codex.';
  } else if (externalProxy) {
    canToggle = false;
    note = `Codex config.toml is already routed through another local proxy (${externalProxy.url}). To avoid config conflicts, chain Context Loom (/proxy/@codex/...) as that proxy's upstream, use "loom wrap codex", or rely on read-only History Sync.`;
  } else {
    const detected = detectCodexDefaultUpstream({ codexHome: configDir, env });
    if (detected.source === 'auth-chatgpt') {
      note =
        'Detected ChatGPT login; connecting routes through /proxy/@codex/.../backend-api/codex and installs a SessionStart auto-start hook.';
    } else if (detected.source === 'config-provider' && detected.modelProvider) {
      note = `Detected custom provider "${detected.modelProvider}" (${detected.upstream}); connecting wraps its base_url and restores it on disconnect.`;
    }
  }

  return {
    id: 'codex',
    name: 'Codex CLI',
    installed,
    binaryPath,
    configDir,
    configDirExists,
    connected,
    connectionKind,
    canToggle,
    ...(note ? { note } : {}),
    ...(externalProxy ? { externalProxy } : {}),
    installCommand: 'loom wrap codex',
    uninstallCommand: 'loom wrap codex',
  };
}

interface ManagedOpenClawState {
  managedPath: string;
  hadEntryBefore: boolean;
  addedLoadPath: boolean;
  updatedAt: string;
}

function getOpenClawConfigPath(stateDir: string): string {
  return join(resolve(stateDir), 'openclaw.json');
}

function getManagedOpenClawStatePath(stateDir: string): string {
  return join(resolve(stateDir), MANAGED_OPENCLAW_STATE_FILE);
}

function readManagedOpenClawState(stateDir: string): ManagedOpenClawState | null {
  const path = getManagedOpenClawStatePath(stateDir);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<ManagedOpenClawState>;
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function hasOpenClawLoomPluginConfigured(config: Record<string, unknown>): {
  hasEntry: boolean;
  enabled: boolean;
  hasInstallRecord: boolean;
} {
  const plugins = asRecord(config.plugins);
  const entries = asRecord(plugins?.entries);
  const entry = asRecord(entries?.[OPENCLAW_PLUGIN_ID]);
  const installs = asRecord(plugins?.installs);
  const hasInstallRecord = Boolean(installs && Object.hasOwn(installs, OPENCLAW_PLUGIN_ID));
  const hasEntry = entry !== undefined;
  const enabled = hasEntry ? entry.enabled !== false : hasInstallRecord;
  return { hasEntry, enabled, hasInstallRecord };
}

function installManagedOpenClawIntegration(opts: {
  stateDir: string;
  pluginDir: string;
  loomBaseUrl: string;
}): void {
  const configPath = getOpenClawConfigPath(opts.stateDir);
  mkdirSync(resolve(opts.stateDir), { recursive: true });

  let rootObj: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, 'utf8').trim();
    if (raw) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(
          `Refusing to rewrite ${configPath} because it uses comments or JSON5 syntax. Add "${resolve(opts.pluginDir)}" to plugins.load.paths and enable plugins.entries["context-loom"] manually.`,
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Invalid OpenClaw config object in ${configPath}`);
      }
      rootObj = parsed as Record<string, unknown>;
    }
  }

  const plugins = { ...(asRecord(rootObj.plugins) ?? {}) };
  const load = { ...(asRecord(plugins.load) ?? {}) };
  const existingPaths = Array.isArray(load.paths)
    ? load.paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    : [];
  const managedPath = resolve(opts.pluginDir);
  const alreadyHasPath = existingPaths.some((p) => resolve(p) === managedPath);
  const nextPaths = alreadyHasPath ? existingPaths : [...existingPaths, managedPath];

  const entries = { ...(asRecord(plugins.entries) ?? {}) };
  const prevEntry = asRecord(entries[OPENCLAW_PLUGIN_ID]);
  const prevHooks = asRecord(prevEntry?.hooks) ?? {};
  const prevConfig = asRecord(prevEntry?.config) ?? {};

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
      autoStart: true,
    },
  };

  load.paths = nextPaths;
  plugins.load = load;
  plugins.entries = entries;
  rootObj.plugins = plugins;

  writeFileSync(configPath, `${JSON.stringify(rootObj, null, 2)}\n`, 'utf8');
  const existingState = readManagedOpenClawState(opts.stateDir);
  const state: ManagedOpenClawState = {
    managedPath,
    hadEntryBefore: existingState ? existingState.hadEntryBefore : prevEntry !== undefined,
    addedLoadPath: existingState ? existingState.addedLoadPath : !alreadyHasPath,
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(
    getManagedOpenClawStatePath(opts.stateDir),
    `${JSON.stringify(state, null, 2)}\n`,
    'utf8',
  );
}

function uninstallManagedOpenClawIntegration(stateDir: string): void {
  const managedState = readManagedOpenClawState(stateDir);
  const configPath = getOpenClawConfigPath(stateDir);
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, 'utf8').trim();
    if (raw) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(
          `Refusing to rewrite ${configPath} because it uses comments or JSON5 syntax; remove context-loom manually.`,
        );
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rootObj = parsed as Record<string, unknown>;
        const plugins = asRecord(rootObj.plugins);
        if (plugins) {
          const load = asRecord(plugins.load);
          if (load && Array.isArray(load.paths) && managedState?.managedPath) {
            const target = resolve(managedState.managedPath);
            const filtered = load.paths.filter(
              (p) => typeof p !== 'string' || resolve(p) !== target,
            );
            if (filtered.length > 0) {
              load.paths = filtered;
            } else {
              delete load.paths;
            }
            if (Object.keys(load).length === 0) delete plugins.load;
          }
          const entries = asRecord(plugins.entries);
          if (entries && Object.hasOwn(entries, OPENCLAW_PLUGIN_ID)) {
            if (managedState?.hadEntryBefore) {
              const prev = asRecord(entries[OPENCLAW_PLUGIN_ID]) ?? {};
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
  const statePath = getManagedOpenClawStatePath(stateDir);
  if (existsSync(statePath)) unlinkSync(statePath);
}

export function detectOpenClawIntegration(
  options: AgentDetectionOptions = {},
): AgentIntegrationStatus {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const configDir = options.openclawStateDir
    ? resolve(options.openclawStateDir)
    : getOpenClawStateDir(env);
  const configDirExists = existsSync(configDir);
  const binaryPath = findExecutableOnPath('openclaw', env, platform);
  const installed = Boolean(binaryPath) || configDirExists;

  const configPath = getOpenClawConfigPath(configDir);
  const parsedConfig = existsSync(configPath) ? readJsoncObject(configPath) : null;
  const managedState = readManagedOpenClawState(configDir);
  const detected = parsedConfig
    ? hasOpenClawLoomPluginConfigured(parsedConfig)
    : { hasEntry: false, enabled: false, hasInstallRecord: false };

  let connectionKind: AgentConnectionKind = 'none';
  let connected = false;
  let canToggle = installed;
  let note: string | undefined;

  if (managedState && detected.enabled) {
    connectionKind = 'managed-shim';
    connected = true;
    canToggle = true;
    note =
      'Connected via ~/.openclaw/openclaw.json with allowConversationAccess and allowModelRequest enabled for live capture and proxy-side context editing.';
  } else if (detected.enabled) {
    connectionKind = 'openclaw-plugin';
    connected = true;
    canToggle = false;
    note =
      'Context Loom is installed via OpenClaw plugin management; run "openclaw plugins uninstall context-loom" to remove it.';
  } else if (!installed) {
    canToggle = false;
    note = 'OpenClaw ("openclaw") was not detected on PATH or under ~/.openclaw.';
  } else if (detected.hasEntry && !detected.enabled) {
    note =
      'Context Loom plugin entry exists in ~/.openclaw/openclaw.json but is disabled. Click Connect to enable it.';
  } else {
    note =
      'Connecting updates ~/.openclaw/openclaw.json (plugins.load.paths + plugins.entries.context-loom) with allowConversationAccess and allowModelRequest enabled.';
  }

  return {
    id: 'openclaw',
    name: 'OpenClaw',
    installed,
    binaryPath,
    configDir,
    configDirExists,
    connected,
    connectionKind,
    canToggle,
    ...(note ? { note } : {}),
    installCommand: 'openclaw plugins install npm:context-loom --force --accept-capabilities',
    uninstallCommand: 'openclaw plugins uninstall context-loom',
  };
}

export function detectAntigravityIntegration(
  options: AgentDetectionOptions = {},
): AgentIntegrationStatus {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const binaryPath =
    findExecutableOnPath('agy', env, platform) ??
    findExecutableOnPath('antigravity', env, platform);
  const configDir = options.antigravityConfigDir
    ? resolve(options.antigravityConfigDir)
    : getAntigravityConfigDir(env);
  const configDirExists = existsSync(configDir);
  const brainDirs = options.antigravityBrainDirs
    ? options.antigravityBrainDirs.map((dir) => resolve(dir))
    : defaultAntigravityBrainRoots(env);
  const anySurfaceDirExists = brainDirs.some((dir) => existsSync(dir) || existsSync(dirname(dir)));
  const installed = Boolean(binaryPath) || configDirExists || anySurfaceDirExists;

  const pluginDir = join(configDir, 'plugins', ANTIGRAVITY_PLUGIN_NAME);
  const manifestPath = join(pluginDir, 'plugin.json');
  const pluginInstalled = existsSync(manifestPath);
  const managedInstall = existsSync(join(pluginDir, MANAGED_ANTIGRAVITY_MARKER_FILE));

  let disabledInConfig = false;
  const configJsonPath = join(configDir, 'config.json');
  if (existsSync(configJsonPath)) {
    const parsed = readJsoncObject(configJsonPath);
    const plugins =
      parsed?.plugins && typeof parsed.plugins === 'object' && !Array.isArray(parsed.plugins)
        ? (parsed.plugins as Record<string, unknown>)
        : null;
    const entry =
      plugins?.[ANTIGRAVITY_PLUGIN_NAME] &&
      typeof plugins[ANTIGRAVITY_PLUGIN_NAME] === 'object' &&
      !Array.isArray(plugins[ANTIGRAVITY_PLUGIN_NAME])
        ? (plugins[ANTIGRAVITY_PLUGIN_NAME] as Record<string, unknown>)
        : null;
    if (entry?.enabled === false) {
      disabledInConfig = true;
    }
  }

  let connectionKind: AgentConnectionKind = 'none';
  let connected = false;
  let canToggle = installed;
  let note: string | undefined;

  if (pluginInstalled && !disabledInConfig) {
    connected = true;
    if (managedInstall) {
      connectionKind = 'managed-shim';
      canToggle = true;
      note =
        'Connected via managed Antigravity plugin (~/.gemini/config/plugins/context-loom) for real-time hook sync and read-only transcript history.';
    } else {
      connectionKind = 'antigravity-plugin';
      canToggle = false;
      note =
        'Found an unmanaged Antigravity plugin under ~/.gemini/config/plugins/context-loom; manage or remove it directly.';
    }
  } else if (pluginInstalled && disabledInConfig) {
    connected = false;
    canToggle = false;
    note =
      'Context Loom Antigravity plugin is installed but disabled in ~/.gemini/config/config.json. Enable it in Antigravity Settings or via "agy plugin enable context-loom".';
  } else if (!installed) {
    canToggle = false;
    note = 'Google Antigravity ("agy") was not detected on PATH or under ~/.gemini/antigravity*.';
  } else {
    note =
      'Connecting installs the managed Antigravity plugin into ~/.gemini/config/plugins/context-loom (SessionStart / PostInvocation / Stop hooks) alongside read-only transcript sync.';
  }

  return {
    id: 'antigravity',
    name: 'Antigravity',
    installed,
    binaryPath,
    configDir,
    configDirExists,
    connected,
    connectionKind,
    canToggle,
    ...(note ? { note } : {}),
    installCommand:
      'agy plugin install https://github.com/yanhuojiyusheng/context-loom/tree/main/extensions/antigravity',
    uninstallCommand: 'agy plugin uninstall context-loom',
  };
}

export function detectAgentIntegrations(
  options: AgentDetectionOptions = {},
): AgentIntegrationStatus[] {
  return [
    detectPiIntegration(options),
    detectDshIntegration(options),
    detectHermesIntegration(options),
    detectOpenCodeIntegration(options),
    detectCodexIntegration(options),
    detectOpenClawIntegration(options),
    detectAntigravityIntegration(options),
  ];
}

function defaultRunCommand(
  binaryPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const isWinCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(binaryPath);
    const command = isWinCmd ? env.ComSpec || 'cmd.exe' : binaryPath;
    const spawnArgs = isWinCmd ? ['/d', '/s', '/c', binaryPath, ...args] : args;
    const child = spawn(command, spawnArgs, {
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const maxOutput = 32 * 1024;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < maxOutput) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < maxOutput) stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      rejectPromise(new Error('Agent integration command timed out after 60s'));
    }, 60_000);
    timer.unref();
    child.once('error', (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

const activeToggles = new Set<string>();

export interface ToggleAgentRequest {
  agent: AgentId;
  enabled: boolean;
  profile?: string;
}

export interface ToggleAgentResult {
  agent: AgentIntegrationStatus;
  message: string;
}

export async function toggleAgentIntegration(
  request: ToggleAgentRequest,
  options: AgentDetectionOptions = {},
): Promise<ToggleAgentResult> {
  const lockKey = `${request.agent}:${request.profile ?? ''}`;
  if (activeToggles.has(lockKey)) {
    throw new AgentToggleError(
      'Another integration operation is already running for this agent',
      409,
    );
  }
  activeToggles.add(lockKey);
  try {
    const env = options.env ?? process.env;
    if (request.agent === 'pi') {
      const current = detectPiIntegration(options);
      if (request.enabled) {
        if (!current.installed) {
          throw new AgentToggleError('Pi was not detected on this machine', 400);
        }
        if (current.connectionKind === 'pi-package') {
          return {
            agent: current,
            message: 'Pi is already connected via the Pi package manager.',
          };
        }
        if (current.connectionKind === 'unmanaged-file') {
          throw new AgentToggleError(
            current.note ?? 'Refusing to overwrite unmanaged Pi extension file',
            409,
          );
        }
        const extensionFile = options.extensionFile ?? runtimeModulePath('extensions/pi');
        await installPi(extensionFile, current.configDir);
        const updated = detectPiIntegration(options);
        return {
          agent: updated,
          message:
            'Connected Pi via managed extension. Restart Pi or run /reload for changes to take effect.',
        };
      }
      if (current.connectionKind === 'pi-package') {
        throw new AgentToggleError(
          'Pi is connected through the Pi package manager; run "pi remove npm:context-loom" to uninstall it.',
          409,
        );
      }
      if (current.connectionKind === 'unmanaged-file') {
        throw new AgentToggleError(
          current.note ?? 'Refusing to remove unmanaged Pi extension file',
          409,
        );
      }
      await uninstallPi(current.configDir);
      const updated = detectPiIntegration(options);
      return {
        agent: updated,
        message: 'Disconnected managed Pi extension. Restart Pi or run /reload to unload it.',
      };
    }

    if (request.agent === 'dsh') {
      const profile = (request.profile ?? 'web').trim();
      if (!VALID_PROFILE_NAME.test(profile) || RESERVED_DSH_PROFILE_DIRS.has(profile)) {
        throw new AgentToggleError(`Invalid DSH profile name: "${profile}"`, 400);
      }
      const current = detectDshIntegration(options);
      if (!current.binaryPath) {
        throw new AgentToggleError('DSH CLI ("dsh") was not found on PATH', 400);
      }
      if (profile === 'desktop') {
        const desktopProfile = current.profiles?.find((item) => item.name === 'desktop');
        if (!desktopProfile?.initialized) {
          throw new AgentToggleError(
            'Open DeepSeek Harness Desktop once to initialize its profile, then quit Desktop before connecting.',
            400,
          );
        }
      }
      const runCmd = options.runCommand ?? defaultRunCommand;
      const rootDir = resolve(options.projectRootDir ?? projectRoot);
      const args = request.enabled
        ? ['plugin', '--profile', profile, 'add', `link:${rootDir}`]
        : ['plugin', '--profile', profile, 'remove', 'context-loom'];
      const childEnv: NodeJS.ProcessEnv = {
        ...env,
        DSH_HOME: current.configDir,
      };
      const outcome = await runCmd(current.binaryPath, args, childEnv);
      if (outcome.exitCode !== 0) {
        const detail = (outcome.stderr || outcome.stdout)
          .trim()
          .split(/\r?\n/u)
          .slice(-4)
          .join(' ');
        throw new AgentToggleError(
          `dsh plugin ${request.enabled ? 'add' : 'remove'} failed (exit ${outcome.exitCode})${detail ? `: ${detail}` : ''}`,
          500,
        );
      }
      const updated = detectDshIntegration(options);
      return {
        agent: updated,
        message: request.enabled
          ? `Connected DSH profile "${profile}". Restart DSH for the bundle to activate.`
          : `Disconnected DSH profile "${profile}". Restart DSH to unload the bundle.`,
      };
    }

    if (request.agent === 'hermes') {
      const current = detectHermesIntegration(options);
      if (!current.binaryPath) {
        throw new AgentToggleError('Hermes CLI ("hermes") was not found on PATH', 400);
      }
      const runCmd = options.runCommand ?? defaultRunCommand;
      const rootDir = resolve(options.projectRootDir ?? projectRoot);
      const pluginDir = join(current.configDir, 'plugins', HERMES_PLUGIN_NAME);
      const markerPath = join(pluginDir, MANAGED_HERMES_MARKER_FILE);
      const childEnv: NodeJS.ProcessEnv = {
        ...env,
        HERMES_HOME: current.configDir,
      };

      if (request.enabled) {
        const pluginExists = existsSync(join(pluginDir, 'plugin.yaml'));
        const isManaged = existsSync(markerPath);
        if (!pluginExists || isManaged) {
          const sourceDir = join(rootDir, 'extensions', 'hermes');
          if (!existsSync(join(sourceDir, 'plugin.yaml'))) {
            throw new AgentToggleError(
              `Bundled Hermes plugin files were not found under ${sourceDir}`,
              500,
            );
          }
          mkdirSync(pluginDir, { recursive: true });
          for (const filename of HERMES_PLUGIN_FILES) {
            copyFileSync(join(sourceDir, filename), join(pluginDir, filename));
          }
          writeFileSync(markerPath, '# Managed by Context Loom\n', 'utf8');
        }
        const outcome = await runCmd(
          current.binaryPath,
          ['plugins', 'enable', HERMES_PLUGIN_NAME],
          childEnv,
        );
        if (outcome.exitCode !== 0) {
          const detail = (outcome.stderr || outcome.stdout)
            .trim()
            .split(/\r?\n/u)
            .slice(-4)
            .join(' ');
          throw new AgentToggleError(
            `hermes plugins enable failed (exit ${outcome.exitCode})${detail ? `: ${detail}` : ''}`,
            500,
          );
        }
        const loomToken =
          options.hermesAuthToken ??
          (options.dataDir ? ensureHermesAuthToken(options.dataDir, env) : null);
        let pairedNow = false;
        if (loomToken) {
          const pairArgs = ['loom', '--pair', loomToken];
          if (options.loomBaseUrl?.trim()) {
            pairArgs.push('--url', options.loomBaseUrl.trim());
          }
          try {
            const pairOutcome = await runCmd(current.binaryPath, pairArgs, childEnv);
            pairedNow = pairOutcome.exitCode === 0;
          } catch {
            pairedNow = false;
          }
        }
        const updated = detectHermesIntegration(options);
        return {
          agent: updated,
          message: pairedNow
            ? 'Connected and paired Hermes Agent plugin. Start a new Hermes session or restart Hermes for changes to take effect.'
            : 'Connected Hermes Agent plugin. Pair it with "hermes loom --pair <token>" (or click Pair below) and restart Hermes for changes to take effect.',
        };
      }

      const outcome = await runCmd(
        current.binaryPath,
        ['plugins', 'disable', HERMES_PLUGIN_NAME],
        childEnv,
      );
      if (outcome.exitCode !== 0) {
        const detail = (outcome.stderr || outcome.stdout)
          .trim()
          .split(/\r?\n/u)
          .slice(-4)
          .join(' ');
        throw new AgentToggleError(
          `hermes plugins disable failed (exit ${outcome.exitCode})${detail ? `: ${detail}` : ''}`,
          500,
        );
      }
      if (existsSync(markerPath)) {
        rmSync(pluginDir, { recursive: true, force: true });
      }
      const updated = detectHermesIntegration(options);
      return {
        agent: updated,
        message: 'Disconnected Hermes Agent plugin. Restart Hermes to unload it.',
      };
    }

    if (request.agent === 'opencode') {
      const current = detectOpenCodeIntegration(options);
      if (request.enabled) {
        if (!current.installed) {
          throw new AgentToggleError('OpenCode was not detected on this machine', 400);
        }
        if (current.connectionKind === 'opencode-plugin') {
          return {
            agent: current,
            message: 'OpenCode is already connected via opencode.json(c).',
          };
        }
        if (current.connectionKind === 'unmanaged-file') {
          throw new AgentToggleError(
            current.note ?? 'Refusing to overwrite unmanaged OpenCode plugin file',
            409,
          );
        }
        const rootDir = resolve(options.projectRootDir ?? projectRoot);
        const opencodeEntry =
          options.opencodeExtensionFile ?? join(rootDir, 'extensions', 'opencode.js');
        installManagedOpenCodeShim(opencodeEntry, current.configDir);
        const updated = detectOpenCodeIntegration(options);
        return {
          agent: updated,
          message:
            'Connected OpenCode via managed plugin shim. OpenCode reloads ~/.config/opencode/plugins automatically (or restart OpenCode).',
        };
      }
      if (current.connectionKind === 'opencode-plugin') {
        throw new AgentToggleError(
          'OpenCode is connected via opencode.json(c); run "opencode plugin remove context-loom" to uninstall it.',
          409,
        );
      }
      if (current.connectionKind === 'unmanaged-file') {
        throw new AgentToggleError(
          current.note ?? 'Refusing to remove unmanaged OpenCode plugin file',
          409,
        );
      }
      uninstallManagedOpenCodeShim(current.configDir);
      const updated = detectOpenCodeIntegration(options);
      return {
        agent: updated,
        message: 'Disconnected managed OpenCode plugin shim. Restart OpenCode if needed.',
      };
    }

    if (request.agent === 'codex') {
      const current = detectCodexIntegration(options);
      if (request.enabled) {
        if (!current.installed) {
          throw new AgentToggleError('Codex CLI was not detected on this machine', 400);
        }
        if (current.connectionKind === 'codex-config') {
          return {
            agent: current,
            message: 'Codex CLI is already connected via manual config.toml settings.',
          };
        }
        if (current.externalProxy) {
          throw new AgentToggleError(
            current.note ??
              `Refusing to overwrite Codex config.toml because it is currently routed through another local proxy (${current.externalProxy.url}).`,
            409,
          );
        }
        const rootDir = resolve(options.projectRootDir ?? projectRoot);
        const port = env.LOOM_PORT?.trim() || '18900';
        const loomBaseUrl =
          options.loomBaseUrl?.trim() || env.LOOM_URL?.trim() || `http://127.0.0.1:${port}`;
        try {
          installManagedCodexIntegration({
            codexHome: current.configDir,
            loomBaseUrl,
            projectRootDir: rootDir,
            env,
          });
        } catch (error) {
          throw new AgentToggleError(
            error instanceof Error ? error.message : 'Failed to update Codex configuration',
            409,
          );
        }
        const updated = detectCodexIntegration(options);
        return {
          agent: updated,
          message:
            'Connected Codex CLI via config.toml and SessionStart auto-start hook. Start a new Codex session for changes to take effect.',
        };
      }
      if (current.connectionKind === 'codex-config') {
        throw new AgentToggleError(
          'Codex CLI is manually configured in config.toml; edit ~/.codex/config.toml directly to disconnect.',
          409,
        );
      }
      const outcome = uninstallManagedCodexIntegration(current.configDir);
      const updated = detectCodexIntegration(options);
      return {
        agent: updated,
        message: outcome.warning
          ? `Disconnected Codex CLI and removed the SessionStart hook, but ${outcome.warning}`
          : outcome.restoredConfig
            ? 'Disconnected Codex CLI and restored previous config.toml and hooks.json settings.'
            : 'Disconnected Codex CLI and removed the SessionStart hook.',
      };
    }

    if (request.agent === 'openclaw') {
      const current = detectOpenClawIntegration(options);
      if (request.enabled) {
        if (!current.installed) {
          throw new AgentToggleError('OpenClaw was not detected on this machine', 400);
        }
        if (current.connectionKind === 'openclaw-plugin') {
          return {
            agent: current,
            message: 'OpenClaw is already connected via OpenClaw plugin management.',
          };
        }
        const rootDir = resolve(options.openclawPluginDir ?? options.projectRootDir ?? projectRoot);
        const port = env.LOOM_PORT?.trim() || '18900';
        const loomBaseUrl =
          options.loomBaseUrl?.trim() || env.LOOM_URL?.trim() || `http://127.0.0.1:${port}`;
        try {
          installManagedOpenClawIntegration({
            stateDir: current.configDir,
            pluginDir: rootDir,
            loomBaseUrl,
          });
        } catch (error) {
          throw new AgentToggleError(
            error instanceof Error ? error.message : 'Failed to update OpenClaw configuration',
            409,
          );
        }
        const updated = detectOpenClawIntegration(options);
        return {
          agent: updated,
          message:
            'Connected OpenClaw via openclaw.json (enabled allowConversationAccess and allowModelRequest). Reload or restart OpenClaw Gateway to activate.',
        };
      }
      if (current.connectionKind === 'openclaw-plugin') {
        throw new AgentToggleError(
          'OpenClaw is connected via OpenClaw plugin management; run "openclaw plugins uninstall context-loom" to remove it.',
          409,
        );
      }
      try {
        uninstallManagedOpenClawIntegration(current.configDir);
      } catch (error) {
        throw new AgentToggleError(
          error instanceof Error ? error.message : 'Failed to update OpenClaw configuration',
          409,
        );
      }
      const updated = detectOpenClawIntegration(options);
      return {
        agent: updated,
        message:
          'Disconnected managed OpenClaw plugin from openclaw.json. Reload or restart OpenClaw Gateway to unload.',
      };
    }

    if (request.agent === 'antigravity') {
      const current = detectAntigravityIntegration(options);
      const pluginDir = join(current.configDir, 'plugins', ANTIGRAVITY_PLUGIN_NAME);
      const markerPath = join(pluginDir, MANAGED_ANTIGRAVITY_MARKER_FILE);
      const legacySkillDir = join(current.configDir, 'skills', ANTIGRAVITY_LEGACY_SKILL_NAME);
      const legacySkillMarker = join(legacySkillDir, MANAGED_ANTIGRAVITY_MARKER_FILE);

      if (request.enabled) {
        if (!current.installed) {
          throw new AgentToggleError('Google Antigravity was not detected on this machine', 400);
        }
        if (current.connectionKind === 'antigravity-plugin') {
          return {
            agent: current,
            message: 'Antigravity is already connected via an existing plugin directory.',
          };
        }
        if (existsSync(join(pluginDir, 'plugin.json')) && !existsSync(markerPath)) {
          throw new AgentToggleError(
            current.note ?? 'Refusing to overwrite unmanaged Antigravity plugin directory',
            409,
          );
        }
        const rootDir = resolve(options.projectRootDir ?? projectRoot);
        const sourceDir = join(rootDir, 'extensions', 'antigravity');
        if (!existsSync(join(sourceDir, 'plugin.json'))) {
          throw new AgentToggleError(
            `Bundled Antigravity plugin files were not found under ${sourceDir}`,
            500,
          );
        }
        mkdirSync(pluginDir, { recursive: true });
        for (const filename of ANTIGRAVITY_PLUGIN_FILES) {
          const destPath = join(pluginDir, filename);
          mkdirSync(dirname(destPath), { recursive: true });
          copyFileSync(join(sourceDir, filename), destPath);
        }
        // Clean up any legacy managed `/loom` helper files from earlier installs.
        for (const legacyEntry of [join(pluginDir, 'skills'), join(pluginDir, 'loom.mjs')]) {
          if (existsSync(legacyEntry)) {
            rmSync(legacyEntry, { recursive: true, force: true });
          }
        }
        if (existsSync(legacySkillMarker)) {
          rmSync(legacySkillDir, { recursive: true, force: true });
        }
        writeFileSync(markerPath, '# Managed by Context Loom\n', 'utf8');

        const updated = detectAntigravityIntegration(options);
        return {
          agent: updated,
          message:
            'Connected Antigravity via managed plugin (~/.gemini/config/plugins/context-loom). Antigravity picks up newly installed plugins on the next turn (or restart).',
        };
      }

      if (current.connectionKind === 'antigravity-plugin') {
        throw new AgentToggleError(
          'Antigravity plugin is unmanaged; remove ~/.gemini/config/plugins/context-loom manually if desired.',
          409,
        );
      }
      if (existsSync(markerPath)) {
        rmSync(pluginDir, { recursive: true, force: true });
      }
      if (existsSync(legacySkillMarker)) {
        rmSync(legacySkillDir, { recursive: true, force: true });
      }
      const updated = detectAntigravityIntegration(options);
      return {
        agent: updated,
        message: 'Disconnected managed Antigravity plugin. Restart Antigravity to unload hooks.',
      };
    }

    throw new AgentToggleError(`Unsupported agent: ${String(request.agent)}`, 400);
  } finally {
    activeToggles.delete(lockKey);
  }
}

export async function pairHermesIntegration(
  options: AgentDetectionOptions = {},
): Promise<ToggleAgentResult> {
  const lockKey = 'hermes:pair';
  if (activeToggles.has(lockKey)) {
    throw new AgentToggleError('Another Hermes pairing operation is already running', 409);
  }
  activeToggles.add(lockKey);
  try {
    const env = options.env ?? process.env;
    const current = detectHermesIntegration(options);
    if (!current.binaryPath) {
      throw new AgentToggleError('Hermes CLI ("hermes") was not found on PATH', 400);
    }
    if (!current.connected) {
      throw new AgentToggleError(
        'Connect and enable the Hermes Agent plugin before pairing it with Context Loom',
        400,
      );
    }
    const loomToken =
      options.hermesAuthToken ?? ensureHermesAuthToken(options.dataDir ?? configuredDataDir(), env);
    const runCmd = options.runCommand ?? defaultRunCommand;
    const childEnv: NodeJS.ProcessEnv = {
      ...env,
      HERMES_HOME: current.configDir,
    };
    const args = ['loom', '--pair', loomToken];
    if (options.loomBaseUrl?.trim()) {
      args.push('--url', options.loomBaseUrl.trim());
    }
    const outcome = await runCmd(current.binaryPath, args, childEnv);
    if (outcome.exitCode !== 0) {
      const detail = (outcome.stderr || outcome.stdout).trim().split(/\r?\n/u).slice(-4).join(' ');
      throw new AgentToggleError(
        `hermes loom --pair failed (exit ${outcome.exitCode})${detail ? `: ${detail}` : ''}`,
        500,
      );
    }
    const updated = detectHermesIntegration({ ...options, hermesAuthToken: loomToken });
    return {
      agent: updated,
      message:
        'Paired Hermes Agent with this local Context Loom server. Start a new Hermes session or restart Hermes for changes to take effect.',
    };
  } finally {
    activeToggles.delete(lockKey);
  }
}

export async function setHermesContextEdit(
  enabled: boolean,
  options: AgentDetectionOptions = {},
): Promise<ToggleAgentResult> {
  const lockKey = 'hermes:context-edit';
  if (activeToggles.has(lockKey)) {
    throw new AgentToggleError('Another Hermes settings update is already running', 409);
  }
  activeToggles.add(lockKey);
  try {
    const env = options.env ?? process.env;
    const current = detectHermesIntegration(options);
    if (!current.binaryPath) {
      throw new AgentToggleError('Hermes CLI ("hermes") was not found on PATH', 400);
    }
    if (!current.connected) {
      throw new AgentToggleError(
        'Connect and enable the Hermes Agent plugin before changing its context editing setting',
        400,
      );
    }
    const runCmd = options.runCommand ?? defaultRunCommand;
    const childEnv: NodeJS.ProcessEnv = {
      ...env,
      HERMES_HOME: current.configDir,
    };
    const outcome = await runCmd(
      current.binaryPath,
      ['loom', '--context-edit', enabled ? 'on' : 'off'],
      childEnv,
    );
    if (outcome.exitCode !== 0) {
      const detail = (outcome.stderr || outcome.stdout).trim().split(/\r?\n/u).slice(-4).join(' ');
      throw new AgentToggleError(
        `hermes loom --context-edit failed (exit ${outcome.exitCode})${detail ? `: ${detail}` : ''}`,
        500,
      );
    }
    const updated = detectHermesIntegration(options);
    return {
      agent: updated,
      message: enabled
        ? 'Enabled opt-in context editing for Hermes Agent. Restart or start a new Hermes session to apply.'
        : 'Disabled context editing for Hermes Agent (capture only).',
    };
  } finally {
    activeToggles.delete(lockKey);
  }
}
