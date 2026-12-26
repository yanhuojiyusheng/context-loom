import { createDshHistoryAdapter } from './adapters/dsh-adapter.ts';
import { AgentSyncManager } from './agent-sync.ts';
import type { AsyncStorage } from './async-storage.ts';
import type { DshSyncState } from './storage-dsh.ts';

export interface DshSyncOptions {
  roots: readonly string[];
  maxFileBytes?: number;
  intervalMs?: number;
  onWarning?: (message: string) => void;
  onSynced?: () => void;
}

export interface DshSyncScanOptions {
  sessionId?: string;
  force?: boolean;
}

/**
 * Compatibility facade over `AgentSyncManager` + `createDshHistoryAdapter`.
 */
export class DshSync {
  private readonly manager: AgentSyncManager;

  constructor(storage: AsyncStorage, options: DshSyncOptions) {
    const adapter = createDshHistoryAdapter({
      roots: options.roots,
      ...(options.maxFileBytes !== undefined ? { maxFileBytes: options.maxFileBytes } : {}),
    });
    this.manager = new AgentSyncManager(storage, {
      adapters: [adapter],
      ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
      ...(options.onWarning ? { onWarning: options.onWarning } : {}),
      ...(options.onSynced ? { onSynced: () => options.onSynced?.() } : {}),
    });
  }

  status(): DshSyncState {
    return this.manager.statusFor('dsh');
  }

  start(): void {
    this.manager.start();
  }

  async stop(): Promise<void> {
    await this.manager.stop();
  }

  async pause(): Promise<void> {
    await this.manager.pause('dsh');
  }

  resume(): void {
    this.manager.resume('dsh');
  }

  scan(options: DshSyncScanOptions = {}): Promise<DshSyncState> {
    return this.manager.scanAgent('dsh', options);
  }
}
