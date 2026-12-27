import { resolve } from 'node:path';
import type { ServiceInfo, StoppedService } from '../../src/service.ts';
import { openLocalUrl } from '../shared/open-url.ts';
import type { OpenCodeCommandDefinition, OpenCodeCommandInvocation } from './types.ts';

export interface OpenCodeLoomCommandDeps {
  baseUrl: string;
  dataDir: string;
  enabled: boolean;
  isReady(): boolean;
  setReady(value: boolean): void;
  find(): Promise<ServiceInfo | null>;
  ensure(): Promise<unknown>;
  stop(): Promise<StoppedService | null>;
  report(sessionID: string, text: string): Promise<void>;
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

function sessionPanelUrl(baseUrl: string, sessionID: string): string {
  const cleanBase = baseUrl.replace(/\/$/, '');
  const trimmed = sessionID.trim();
  if (trimmed) {
    return `${cleanBase}/?session=${encodeURIComponent(trimmed)}`;
  }
  return cleanBase;
}

export function createOpenCodeLoomCommand(
  deps: OpenCodeLoomCommandDeps,
): OpenCodeCommandDefinition {
  const openUrl = deps.openUrl ?? openLocalUrl;

  return {
    name: 'loom',
    description: 'Manage Context Loom local proxy & web UI (status, open, start, stop, restart)',
    async execute(invocation: OpenCodeCommandInvocation): Promise<void> {
      const parts = (invocation.prompt?.text ?? '').trim().split(/\s+/).filter(Boolean);
      const subcommand = (parts[0] ?? 'status').toLowerCase();
      const panelUrl = sessionPanelUrl(deps.baseUrl, invocation.sessionID);

      if (subcommand === 'help' || subcommand === '-h' || subcommand === '--help') {
        await deps.report(
          invocation.sessionID,
          [
            'Context Loom commands:',
            '  /loom [status]  Show service status & current session URL',
            '  /loom open      Open the current session in your browser',
            '  /loom start     Start or reuse the local background service',
            '  /loom stop      Stop the local background service',
            '  /loom restart   Restart the local background service',
          ].join('\n'),
        );
        return;
      }

      if (parts.length > 1) {
        await deps.report(
          invocation.sessionID,
          'Usage: /loom [status|open|start|stop|restart|help]',
        );
        return;
      }

      try {
        if (subcommand === 'status') {
          const info = await deps.find();
          if (!info) {
            deps.setReady(false);
            await deps.report(
              invocation.sessionID,
              `Context Loom is not running (${deps.baseUrl}). Run /loom start to launch it.`,
            );
            return;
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
          await deps.report(
            invocation.sessionID,
            `Context Loom running (pid ${info.pid}, ${mode})\nPanel: ${panelUrl}\nData: ${info.dataDir}`,
          );
          return;
        }

        if (subcommand === 'start') {
          const info = await deps.ensure();
          if (deps.enabled) deps.setReady(true);
          await deps.report(
            invocation.sessionID,
            `Context Loom ready (${formatServiceInfo(info)}).\nPanel: ${panelUrl}`,
          );
          return;
        }

        if (subcommand === 'open') {
          const existing = await deps.find();
          if (existing && resolve(existing.dataDir) !== resolve(deps.dataDir)) {
            await deps.report(
              invocation.sessionID,
              `Context Loom is running with a dataDir mismatch (${existing.dataDir}); not opening it for this session. Run /loom status to inspect it.`,
            );
            return;
          }
          if (!existing) {
            await deps.ensure();
            if (deps.enabled) deps.setReady(true);
          } else if (deps.enabled && !deps.isReady()) {
            deps.setReady(true);
          }
          try {
            await openUrl(panelUrl);
            await deps.report(invocation.sessionID, `Opened Context Loom: ${panelUrl}`);
          } catch (error) {
            await deps.report(
              invocation.sessionID,
              `Could not launch browser (${errorMessage(error)}). Open manually: ${panelUrl}`,
            );
          }
          return;
        }

        if (subcommand === 'stop') {
          const stopped = await deps.stop();
          deps.setReady(false);
          if (!stopped) {
            await deps.report(
              invocation.sessionID,
              `Context Loom is not running (${deps.baseUrl}).`,
            );
            return;
          }
          if (stopped.receipt.status === 'failed') {
            await deps.report(
              invocation.sessionID,
              `Context Loom stopped (pid ${stopped.pid}), but shutdown reported an error: ${stopped.receipt.error}`,
            );
            return;
          }
          const suffix =
            stopped.receipt.status === 'unconfirmed' ? ' (graceful receipt unconfirmed)' : '';
          await deps.report(
            invocation.sessionID,
            `Context Loom stopped (pid ${stopped.pid})${suffix}. OpenCode will forward directly to upstream until restarted.`,
          );
          return;
        }

        if (subcommand === 'restart') {
          await deps.stop();
          deps.setReady(false);
          const info = await deps.ensure();
          if (deps.enabled) deps.setReady(true);
          await deps.report(
            invocation.sessionID,
            `Context Loom restarted (${formatServiceInfo(info)}).\nPanel: ${panelUrl}`,
          );
          return;
        }

        await deps.report(
          invocation.sessionID,
          `Unknown subcommand "${subcommand}". Usage: /loom [status|open|start|stop|restart|help]`,
        );
      } catch (error) {
        await deps.report(
          invocation.sessionID,
          `Context Loom ${subcommand} failed: ${errorMessage(error)}`,
        );
      }
    },
  };
}
