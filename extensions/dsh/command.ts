import { resolve } from 'node:path';
import type { ServiceInfo, StoppedService } from '../../src/service.ts';
import { openLocalUrl } from '../shared/open-url.ts';
import type { DshCommandDefinition, DshCommandInvocation, DshCommandResult } from './types.ts';

export interface DshLoomCommandDeps {
  baseUrl: string;
  dataDir: string;
  enabled: boolean;
  isReady(): boolean;
  setReady(value: boolean): void;
  find(): Promise<ServiceInfo | null>;
  ensure(): Promise<unknown>;
  stop(): Promise<StoppedService | null>;
  openUrl?: ((url: string) => Promise<void>) | undefined;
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

function sessionPanelUrl(baseUrl: string, invocation: DshCommandInvocation): string {
  const cleanBase = baseUrl.replace(/\/$/, '');
  const id = invocation.agent?.session?.id;
  if (typeof id === 'string' && id.trim()) {
    return `${cleanBase}/?session=${encodeURIComponent(id.trim())}`;
  }
  return cleanBase;
}

export function createDshLoomCommand(deps: DshLoomCommandDeps): DshCommandDefinition {
  const openUrl = deps.openUrl ?? openLocalUrl;

  return {
    name: 'loom',
    description: 'Manage Context Loom local proxy & web UI (status, open, start, stop, restart)',
    input: {
      hint: '[status|open|start|stop|restart|help]',
    },
    async handler(invocation: DshCommandInvocation): Promise<DshCommandResult> {
      if (invocation.signal?.aborted) {
        return { kind: 'error', text: 'Command aborted.' };
      }
      const parts = invocation.rawInput.trim().split(/\s+/).filter(Boolean);
      const subcommand = (parts[0] ?? 'status').toLowerCase();
      const panelUrl = sessionPanelUrl(deps.baseUrl, invocation);

      if (subcommand === 'help' || subcommand === '-h' || subcommand === '--help') {
        return {
          kind: 'success',
          text: [
            'Context Loom commands:',
            '  /loom [status]  Show service status & current session URL',
            '  /loom open      Open the current session in your browser',
            '  /loom start     Start or reuse the local background service',
            '  /loom stop      Stop the local background service',
            '  /loom restart   Restart the local background service',
          ].join('\n'),
        };
      }

      if (parts.length > 1) {
        return {
          kind: 'error',
          text: 'Usage: /loom [status|open|start|stop|restart|help]',
        };
      }

      try {
        if (subcommand === 'status') {
          const info = await deps.find();
          if (!info) {
            deps.setReady(false);
            return {
              kind: 'success',
              text: `Context Loom is not running (${deps.baseUrl}). Run /loom start to launch it.`,
            };
          }
          const sameDir = resolve(info.dataDir) === resolve(deps.dataDir);
          if (sameDir && deps.enabled && !deps.isReady()) deps.setReady(true);
          const mode = !deps.enabled
            ? 'capture disabled by config'
            : sameDir
              ? deps.isReady()
                ? 'proxy active'
                : 'proxy inactive'
              : `dataDir mismatch (${info.dataDir})`;
          return {
            kind: 'success',
            text: `Context Loom running (pid ${info.pid}, ${mode})\nPanel: ${panelUrl}\nData: ${info.dataDir}`,
          };
        }

        if (subcommand === 'start') {
          const info = await deps.ensure();
          if (deps.enabled) deps.setReady(true);
          return {
            kind: 'success',
            text: `Context Loom ready (${formatServiceInfo(info)}).\nPanel: ${panelUrl}`,
          };
        }

        if (subcommand === 'open') {
          const existing = await deps.find();
          if (existing && resolve(existing.dataDir) !== resolve(deps.dataDir)) {
            return {
              kind: 'error',
              text: `Context Loom is running with a dataDir mismatch (${existing.dataDir}); not opening it for this session. Run /loom status to inspect it.`,
            };
          }
          if (!existing) {
            await deps.ensure();
            if (deps.enabled) deps.setReady(true);
          } else if (deps.enabled && !deps.isReady()) {
            deps.setReady(true);
          }
          try {
            await openUrl(panelUrl);
            return { kind: 'success', text: `Opened Context Loom: ${panelUrl}` };
          } catch (error) {
            return {
              kind: 'success',
              text: `Could not launch browser (${errorMessage(error)}). Open manually: ${panelUrl}`,
            };
          }
        }

        if (subcommand === 'stop') {
          const stopped = await deps.stop();
          deps.setReady(false);
          if (!stopped) {
            return { kind: 'success', text: `Context Loom is not running (${deps.baseUrl}).` };
          }
          if (stopped.receipt.status === 'failed') {
            return {
              kind: 'error',
              text: `Context Loom stopped (pid ${stopped.pid}), but shutdown reported an error: ${stopped.receipt.error}`,
            };
          }
          const suffix =
            stopped.receipt.status === 'unconfirmed' ? ' (graceful receipt unconfirmed)' : '';
          return {
            kind: 'success',
            text: `Context Loom stopped (pid ${stopped.pid})${suffix}. DSH will forward directly to upstream until restarted.`,
          };
        }

        if (subcommand === 'restart') {
          await deps.stop();
          deps.setReady(false);
          const info = await deps.ensure();
          if (deps.enabled) deps.setReady(true);
          return {
            kind: 'success',
            text: `Context Loom restarted (${formatServiceInfo(info)}).\nPanel: ${panelUrl}`,
          };
        }

        return {
          kind: 'error',
          text: `Unknown subcommand "${subcommand}". Usage: /loom [status|open|start|stop|restart|help]`,
        };
      } catch (error) {
        return {
          kind: 'error',
          text: `Context Loom ${subcommand} failed: ${errorMessage(error)}`,
        };
      }
    },
  };
}
