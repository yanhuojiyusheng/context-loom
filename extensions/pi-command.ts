import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ServiceInfo, StoppedService } from '../src/service.ts';

export type PiNotifyLevel = 'info' | 'warning' | 'error';

export interface PiCommandAutocompleteItem {
  value: string;
  label: string;
  description?: string;
}

export interface PiCommandContext {
  sessionManager?: {
    getSessionId?(): string;
  };
  ui?: {
    notify?(message: string, type?: PiNotifyLevel): void;
  };
}

export interface PiCommandDefinition {
  description: string;
  getArgumentCompletions?(prefix: string): PiCommandAutocompleteItem[] | null;
  handler(args: string, ctx: PiCommandContext): Promise<void> | void;
}

export interface LoomCommandDeps<TCtx extends PiCommandContext = PiCommandContext> {
  baseUrl: string;
  dataDir: string;
  isReady(): boolean;
  setReady(value: boolean, ctx: TCtx): void;
  find(): Promise<ServiceInfo | null>;
  ensure(): Promise<unknown>;
  stop(): Promise<StoppedService | null>;
  onStarted(ctx: TCtx): void;
  openUrl?: ((url: string) => Promise<void>) | undefined;
  agentDir?: (() => string) | undefined;
}

const SUBCOMMANDS: readonly PiCommandAutocompleteItem[] = [
  { value: 'status', label: 'status', description: 'Show service status and session URL' },
  { value: 'open', label: 'open', description: 'Open the web UI in your browser' },
  { value: 'start', label: 'start', description: 'Start or reuse the local service' },
  { value: 'stop', label: 'stop', description: 'Gracefully stop the local service' },
  { value: 'restart', label: 'restart', description: 'Restart the local service' },
  { value: 'help', label: 'help', description: 'Show /loom commands and CLI path hint' },
];

function notify(ctx: PiCommandContext, message: string, level: PiNotifyLevel = 'info'): void {
  if (ctx.ui?.notify) {
    ctx.ui.notify(message, level);
    return;
  }
  if (level === 'error') console.error(`[context-loom] ${message}`);
  else console.log(`[context-loom] ${message}`);
}

function sessionPanelUrl(baseUrl: string, ctx: PiCommandContext): string {
  const cleanBase = baseUrl.replace(/\/$/, '');
  try {
    const id = ctx.sessionManager?.getSessionId?.();
    if (typeof id === 'string' && id.trim()) {
      return `${cleanBase}/?session=${encodeURIComponent(id.trim())}`;
    }
  } catch {
    // Session manager may not be initialized; fall back to home URL.
  }
  return cleanBase;
}

function defaultAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
}

function defaultCliBinPath(agentDir: string): string {
  return join(
    agentDir,
    'npm',
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'loom.cmd' : 'loom',
  );
}

export function openLocalUrl(url: string): Promise<void> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
    return Promise.reject(new Error(`Refusing to open non-loopback URL: ${url}`));
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const [cmd, args] =
      process.platform === 'darwin'
        ? ['open', [url]]
        : process.platform === 'win32'
          ? ['cmd', ['/c', 'start', '', url]]
          : ['xdg-open', [url]];
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    let settled = false;
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolvePromise();
    });
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatServiceInfo(info: ServiceInfo | unknown): string {
  if (info && typeof info === 'object' && 'pid' in info && typeof info.pid === 'number') {
    return `pid ${info.pid}`;
  }
  return 'running';
}

export function createLoomCommand<TCtx extends PiCommandContext>(
  deps: LoomCommandDeps<TCtx>,
): PiCommandDefinition {
  const openUrl = deps.openUrl ?? openLocalUrl;
  const getAgentDir = deps.agentDir ?? defaultAgentDir;

  return {
    description: 'Manage Context Loom local proxy & web UI (status, open, start, stop, restart)',
    getArgumentCompletions(prefix: string): PiCommandAutocompleteItem[] | null {
      const trimmed = prefix.trim().toLowerCase();
      if (trimmed.includes(' ')) return null;
      const matches = SUBCOMMANDS.filter((item) => item.value.startsWith(trimmed));
      return matches.length > 0 ? matches : null;
    },
    async handler(rawArgs: string, ctx: PiCommandContext): Promise<void> {
      const typedCtx = ctx as TCtx;
      const parts = rawArgs.trim().split(/\s+/).filter(Boolean);
      const subcommand = (parts[0] ?? 'status').toLowerCase();
      const panelUrl = sessionPanelUrl(deps.baseUrl, ctx);

      if (subcommand === 'help' || subcommand === '-h' || subcommand === '--help') {
        const binPath = defaultCliBinPath(getAgentDir());
        notify(
          ctx,
          [
            'Context Loom commands:',
            '  /loom [status]  Show service status & current session URL',
            '  /loom open      Open the current session in your browser',
            '  /loom start     Start or reuse the local background service',
            '  /loom stop      Stop the local background service',
            '  /loom restart   Restart the local background service',
            `Terminal CLI (already installed by pi): ${binPath}`,
          ].join('\n'),
          'info',
        );
        return;
      }

      if (parts.length > 1) {
        notify(ctx, 'Usage: /loom [status|open|start|stop|restart|help]', 'warning');
        return;
      }

      try {
        if (subcommand === 'status') {
          const info = await deps.find();
          if (!info) {
            deps.setReady(false, typedCtx);
            notify(
              ctx,
              `Context Loom is not running (${deps.baseUrl}). Run /loom start to launch it.`,
              'warning',
            );
            return;
          }
          const sameDir = resolve(info.dataDir) === resolve(deps.dataDir);
          if (sameDir && !deps.isReady()) {
            deps.setReady(true, typedCtx);
            deps.onStarted(typedCtx);
          }
          const mode = sameDir
            ? deps.isReady()
              ? 'proxy active'
              : 'proxy inactive'
            : `dataDir mismatch (${info.dataDir})`;
          notify(
            ctx,
            `Context Loom running (pid ${info.pid}, ${mode})\nPanel: ${panelUrl}\nData: ${info.dataDir}`,
            sameDir ? 'info' : 'warning',
          );
          return;
        }

        if (subcommand === 'start') {
          const info = await deps.ensure();
          deps.setReady(true, typedCtx);
          deps.onStarted(typedCtx);
          notify(
            ctx,
            `Context Loom ready (${formatServiceInfo(info)}).\nPanel: ${panelUrl}`,
            'info',
          );
          return;
        }

        if (subcommand === 'open') {
          const existing = await deps.find();
          if (existing && resolve(existing.dataDir) !== resolve(deps.dataDir)) {
            notify(
              ctx,
              `Context Loom is running with a dataDir mismatch (${existing.dataDir}); not opening it for this session. Run /loom status to inspect it.`,
              'warning',
            );
            return;
          }
          if (!existing) {
            await deps.ensure();
            deps.setReady(true, typedCtx);
            deps.onStarted(typedCtx);
          } else if (!deps.isReady()) {
            deps.setReady(true, typedCtx);
            deps.onStarted(typedCtx);
          }
          try {
            await openUrl(panelUrl);
            notify(ctx, `Opened Context Loom: ${panelUrl}`, 'info');
          } catch (error) {
            notify(
              ctx,
              `Could not launch browser (${errorMessage(error)}). Open manually: ${panelUrl}`,
              'warning',
            );
          }
          return;
        }

        if (subcommand === 'stop') {
          const stopped = await deps.stop();
          deps.setReady(false, typedCtx);
          if (!stopped) {
            notify(ctx, `Context Loom is not running (${deps.baseUrl}).`, 'info');
            return;
          }
          if (stopped.receipt.status === 'failed') {
            notify(
              ctx,
              `Context Loom stopped (pid ${stopped.pid}), but shutdown reported an error: ${stopped.receipt.error}`,
              'warning',
            );
            return;
          }
          const suffix =
            stopped.receipt.status === 'unconfirmed' ? ' (graceful receipt unconfirmed)' : '';
          notify(
            ctx,
            `Context Loom stopped (pid ${stopped.pid})${suffix}. Pi will forward directly to upstream until restarted.`,
            stopped.receipt.status === 'unconfirmed' ? 'warning' : 'info',
          );
          return;
        }

        if (subcommand === 'restart') {
          await deps.stop();
          deps.setReady(false, typedCtx);
          const info = await deps.ensure();
          deps.setReady(true, typedCtx);
          deps.onStarted(typedCtx);
          notify(
            ctx,
            `Context Loom restarted (${formatServiceInfo(info)}).\nPanel: ${panelUrl}`,
            'info',
          );
          return;
        }

        notify(
          ctx,
          `Unknown subcommand "${subcommand}". Usage: /loom [status|open|start|stop|restart|help]`,
          'warning',
        );
      } catch (error) {
        notify(ctx, `Context Loom ${subcommand} failed: ${errorMessage(error)}`, 'error');
      }
    },
  };
}
