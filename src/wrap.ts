import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import {
  AGENT_DESCRIPTORS,
  type AgentDescriptor,
  buildTaggedProxyUrl,
  getAgentDescriptor,
  parseAgentId,
  resolveWrapAgentForCommand,
  unwrapProxyUrl,
} from './agent-registry.ts';
import { detectCodexDefaultUpstream, isCodexExecutable } from './codex-config.ts';
import { ensureService, findService, type serviceOptions } from './service.ts';

export const wrapUsage = `Usage:
  loom wrap [--agent <id>] [--upstream <url>] [--no-start] [--] <command> [args...]

Launch an AI coding agent with Context Loom proxy routing injected for this process only,
without modifying the agent's local configuration files.

Supported presets (--agent or inferred from <command>):
  claude-code   (claude)      ANTHROPIC_BASE_URL -> https://api.anthropic.com
  codex         (codex)       -c openai_base_url=<proxy> + disable WS (+ OPENAI_BASE_URL)
  opencode      (opencode)    OPENAI_BASE_URL, ANTHROPIC_BASE_URL
  gemini-cli    (gemini)      GOOGLE_GEMINI_BASE_URL -> https://generativelanguage.googleapis.com
  hermes        (hermes)      OPENAI_BASE_URL, ANTHROPIC_BASE_URL

Options:
  --agent <id>       Override the detected agent preset
  --upstream <url>   Override the upstream base URL wrapped through Loom
  --no-start         Do not auto-start Loom; if stopped, run <command> directly without proxy
  -h, --help         Show this help message`;

export type ParsedWrapArgs =
  | { help: true }
  | {
      help: false;
      agent?: string;
      upstream?: string;
      noStart: boolean;
      command: string;
      commandArgs: string[];
    };

export function parseWrapArgs(argv: readonly string[]): ParsedWrapArgs {
  if (argv.length === 0) {
    throw new Error(`Missing command to wrap.\n\n${wrapUsage}`);
  }
  let agent: string | undefined;
  let upstream: string | undefined;
  let noStart = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? '';
    if (token === '--') {
      const command = argv[i + 1];
      if (!command) throw new Error(`Missing command after "--".\n\n${wrapUsage}`);
      return {
        help: false,
        ...(agent !== undefined ? { agent } : {}),
        ...(upstream !== undefined ? { upstream } : {}),
        noStart,
        command,
        commandArgs: argv.slice(i + 2),
      };
    }
    if (token === '-h' || token === '--help') {
      return { help: true };
    }
    if (token === '--no-start') {
      noStart = true;
      continue;
    }
    if (token === '--agent') {
      const value = argv[i + 1];
      if (!value) throw new Error('Missing value for --agent');
      agent = value;
      i++;
      continue;
    }
    if (token.startsWith('--agent=')) {
      const value = token.slice('--agent='.length);
      if (!value) throw new Error('Missing value for --agent');
      agent = value;
      continue;
    }
    if (token === '--upstream') {
      const value = argv[i + 1];
      if (!value) throw new Error('Missing value for --upstream');
      upstream = value;
      i++;
      continue;
    }
    if (token.startsWith('--upstream=')) {
      const value = token.slice('--upstream='.length);
      if (!value) throw new Error('Missing value for --upstream');
      upstream = value;
      continue;
    }
    if (token.startsWith('-')) {
      throw new Error(`Unknown option for loom wrap: ${token}\n\n${wrapUsage}`);
    }
    return {
      help: false,
      ...(agent !== undefined ? { agent } : {}),
      ...(upstream !== undefined ? { upstream } : {}),
      noStart,
      command: token,
      commandArgs: argv.slice(i + 1),
    };
  }

  throw new Error(`Missing command to wrap.\n\n${wrapUsage}`);
}

export function supportedWrapAgentList(): string {
  return AGENT_DESCRIPTORS.filter((d) => d.wrapSupported)
    .map((d) => d.id)
    .join(', ');
}

export function resolveWrapDescriptor(command: string, explicitAgent?: string): AgentDescriptor {
  if (explicitAgent !== undefined) {
    const id = parseAgentId(explicitAgent, { allowAliases: true });
    if (!id) {
      throw new Error(
        `Unknown agent "${explicitAgent}". Supported wrap agents: ${supportedWrapAgentList()}.`,
      );
    }
    const descriptor = getAgentDescriptor(id);
    if (!descriptor.wrapSupported || !descriptor.wrapEnv?.length) {
      throw new Error(
        `Agent "${id}" uses native plugin integration and does not support "loom wrap". Supported wrap agents: ${supportedWrapAgentList()}.`,
      );
    }
    return descriptor;
  }
  const inferred = resolveWrapAgentForCommand(command);
  if (!inferred?.wrapEnv?.length) {
    throw new Error(
      `Could not infer a wrap preset for "${command}". Pass --agent <${supportedWrapAgentList()}>.`,
    );
  }
  return inferred;
}

export interface InjectedWrapEnvEntry {
  envVar: string;
  upstream: string;
  proxyUrl: string;
  codexModelProvider?: string;
}

export function buildWrapEnv(options: {
  loomBaseUrl: string;
  descriptor: AgentDescriptor;
  baseEnv?: NodeJS.ProcessEnv;
  upstreamOverride?: string;
}): { env: NodeJS.ProcessEnv; injected: InjectedWrapEnvEntry[] } {
  const { loomBaseUrl, descriptor, upstreamOverride } = options;
  const baseEnv = options.baseEnv ?? process.env;
  const nextEnv: NodeJS.ProcessEnv = { ...baseEnv };
  const injected: InjectedWrapEnvEntry[] = [];
  const origin = new URL(loomBaseUrl).origin;
  const codexDetected =
    descriptor.id === 'codex' ? detectCodexDefaultUpstream({ env: baseEnv }) : undefined;

  for (const spec of descriptor.wrapEnv ?? []) {
    let existingRaw = baseEnv[spec.envVar]?.trim() || undefined;
    if (!existingRaw && spec.aliasEnvVars) {
      for (const alias of spec.aliasEnvVars) {
        const candidate = baseEnv[alias]?.trim();
        if (candidate) {
          existingRaw = candidate;
          break;
        }
      }
    }
    const chosenRaw =
      upstreamOverride?.trim() ||
      (descriptor.id === 'codex' && codexDetected ? codexDetected.upstream : undefined) ||
      existingRaw ||
      spec.defaultUpstream;
    const unwrapped = unwrapProxyUrl(chosenRaw)?.upstream ?? chosenRaw;
    const proxyUrl = buildTaggedProxyUrl(origin, descriptor.id, unwrapped);
    nextEnv[spec.envVar] = proxyUrl;
    injected.push({
      envVar: spec.envVar,
      upstream: unwrapped,
      proxyUrl,
      ...(codexDetected?.source === 'config-provider' && codexDetected.modelProvider
        ? { codexModelProvider: codexDetected.modelProvider }
        : {}),
    });
  }

  nextEnv.LOOM_WRAPPED_AGENT = descriptor.id;
  nextEnv.LOOM_URL = origin;
  return { env: nextEnv, injected };
}

const METADATA_ONLY_FLAGS = new Set(['-h', '--help', '-V', '--version']);
const BARE_TOML_KEY_RE = /^[A-Za-z0-9_-]+$/u;

function formatTomlPathSegment(key: string): string {
  return BARE_TOML_KEY_RE.test(key) ? key : JSON.stringify(key);
}

export function buildWrapCommandArgs(options: {
  descriptor: AgentDescriptor;
  command: string;
  commandArgs: readonly string[];
  injected: readonly InjectedWrapEnvEntry[];
}): string[] {
  const { descriptor, command, commandArgs, injected } = options;
  if (descriptor.id !== 'codex' || !isCodexExecutable(command)) {
    return [...commandArgs];
  }
  const firstArg = commandArgs[0];
  if (firstArg && METADATA_ONLY_FLAGS.has(firstArg)) {
    return [...commandArgs];
  }
  const openaiEntry = injected.find((entry) => entry.envVar === 'OPENAI_BASE_URL');
  if (!openaiEntry) {
    return [...commandArgs];
  }
  if (openaiEntry.codexModelProvider && openaiEntry.codexModelProvider !== 'openai') {
    const providerKey = formatTomlPathSegment(openaiEntry.codexModelProvider);
    return [
      '-c',
      `model_providers.${providerKey}.base_url=${JSON.stringify(openaiEntry.proxyUrl)}`,
      '-c',
      `model_providers.${providerKey}.supports_websockets=false`,
      '-c',
      'features.responses_websockets=false',
      '-c',
      'features.responses_websockets_v2=false',
      ...commandArgs,
    ];
  }
  return [
    '-c',
    `openai_base_url=${JSON.stringify(openaiEntry.proxyUrl)}`,
    '-c',
    'features.responses_websockets=false',
    '-c',
    'features.responses_websockets_v2=false',
    ...commandArgs,
  ];
}

function exitCodeForSignal(signal: NodeJS.Signals): number {
  const signals = osConstants.signals as Record<string, number>;
  const num = signals[signal];
  return typeof num === 'number' && Number.isFinite(num) ? 128 + num : 1;
}

export async function spawnWrappedProcess(
  command: string,
  commandArgs: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<number> {
  return await new Promise<number>((resolveExit) => {
    const child = spawn(command, commandArgs, {
      env,
      stdio: 'inherit',
    });

    const forwardSigInt = () => {
      if (!child.killed) child.kill('SIGINT');
    };
    const forwardSigTerm = () => {
      if (!child.killed) child.kill('SIGTERM');
    };
    process.on('SIGINT', forwardSigInt);
    process.on('SIGTERM', forwardSigTerm);

    const cleanup = () => {
      process.off('SIGINT', forwardSigInt);
      process.off('SIGTERM', forwardSigTerm);
    };

    child.on('error', (error) => {
      cleanup();
      const code = (error as NodeJS.ErrnoException).code;
      console.error(
        `loom wrap: failed to launch "${command}": ${error instanceof Error ? error.message : String(error)}`,
      );
      resolveExit(code === 'ENOENT' ? 127 : 1);
    });

    child.on('exit', (code, signal) => {
      cleanup();
      if (code !== null) {
        resolveExit(code);
        return;
      }
      resolveExit(signal ? exitCodeForSignal(signal) : 1);
    });
  });
}

export async function runWrapCommand(
  args: readonly string[],
  serviceOpts: ReturnType<typeof serviceOptions>,
  deps?: {
    baseEnv?: NodeJS.ProcessEnv;
    findRunning?: typeof findService;
    ensureRunning?: typeof ensureService;
    spawnProcess?: typeof spawnWrappedProcess;
  },
): Promise<number> {
  const parsed = parseWrapArgs(args);
  if (parsed.help) {
    console.log(wrapUsage);
    return 0;
  }

  const descriptor = resolveWrapDescriptor(parsed.command, parsed.agent);
  const baseEnv = deps?.baseEnv ?? process.env;
  const findRunning = deps?.findRunning ?? findService;
  const ensureRunning = deps?.ensureRunning ?? ensureService;
  const spawnProcess = deps?.spawnProcess ?? spawnWrappedProcess;

  let serviceReady = false;
  if (parsed.noStart) {
    let running: Awaited<ReturnType<typeof findRunning>> = null;
    try {
      running = await findRunning(serviceOpts.baseUrl);
    } catch (error) {
      // A foreign HTTP listener on the configured port means Loom is not running: run directly.
      if ((error as { code?: unknown } | null)?.code !== 'LOOM_PORT_OCCUPIED') throw error;
    }
    serviceReady = Boolean(running);
    if (!serviceReady) {
      console.error(
        `loom wrap: service is not running at ${serviceOpts.baseUrl} (--no-start); running "${parsed.command}" directly without proxy capture.`,
      );
    }
  } else {
    await ensureRunning(serviceOpts);
    serviceReady = true;
  }

  const builtWrap = serviceReady
    ? buildWrapEnv({
        loomBaseUrl: serviceOpts.baseUrl,
        descriptor,
        baseEnv,
        ...(parsed.upstream !== undefined ? { upstreamOverride: parsed.upstream } : {}),
      })
    : undefined;
  const childEnv = builtWrap ? builtWrap.env : baseEnv;
  const childArgs = builtWrap
    ? buildWrapCommandArgs({
        descriptor,
        command: parsed.command,
        commandArgs: parsed.commandArgs,
        injected: builtWrap.injected,
      })
    : parsed.commandArgs;

  return spawnProcess(parsed.command, childArgs, childEnv);
}
