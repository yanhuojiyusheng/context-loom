import { randomUUID } from 'node:crypto';
import { piCurrentMaxBytes } from './pi-current-limits.ts';
import type { TokenEstimate } from './tokens.ts';

export type PiNativeContext = {
  capturedAt: string;
  source?: 'session-file' | 'runtime';
  sourcePath?: string;
  recordedAt?: string;
  partial?: boolean;
  branchId: string | null;
  contextFormat?: 'request';
  systemPrompt: string;
  messages: unknown[];
  tools: unknown[];
  model: { provider: string | null; id: string | null; api: string | null } | null;
  thinkingLevel: string | null;
  busy?: boolean;
  sessionName?: string;
};
type Hello = {
  instanceId: string;
  sessionId: string;
  revision: number;
  branchId: string | null;
  supported: boolean;
};
type Client = Hello & {
  seen: number;
  result?: {
    requestId: string;
    revision: number;
    id: string;
    bytes: number;
    snapshot?: PiNativeContext;
    error?: string;
  };
};
type Demand = {
  id: string;
  sessionId: string;
  until: number;
  instanceId: string | undefined;
};
export type PiCurrentView = {
  state: 'offline' | 'waiting' | 'conflict' | 'unsupported' | 'ready' | 'error';
  sessionId: string;
  instances: { instanceId: string; branchId: string | null }[];
  instanceId?: string;
  snapshotId?: string;
  snapshot?: PiNativeContext;
  tokens?: TokenEstimate;
  error?: string;
  unchanged?: boolean;
};

const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected an object');
  return value as Record<string, unknown>;
};
const identifier = (value: unknown): string => {
  if (typeof value !== 'string' || !value || value.length > 512)
    throw new Error('Invalid Pi current identifier');
  return value;
};

/** Demand-driven, bounded RAM only. No runtime snapshot is written into the history database. */
export class PiCurrentBroker {
  private readonly clients = new Map<string, Client>();
  private readonly demands = new Map<string, Demand>();
  private readonly now: () => number;
  private readonly maxBytes: number;
  constructor(options: { now?: () => number; maxBytes?: number } = {}) {
    this.now = options.now ?? (() => performance.now());
    this.maxBytes = options.maxBytes ?? piCurrentMaxBytes;
  }
  private demandKey(sessionId: string, instanceId?: string): string {
    return JSON.stringify([sessionId, instanceId ?? null]);
  }
  private sessionDemandUntil(sessionId: string): number {
    let until = 0;
    for (const demand of this.demands.values()) {
      if (demand.sessionId === sessionId && demand.until > until) until = demand.until;
    }
    return until;
  }
  private prune(): void {
    const now = this.now();
    for (const [id, client] of this.clients) {
      if (client.seen < now - 12000) this.clients.delete(id);
      else if (this.sessionDemandUntil(client.sessionId) < now - 15000) delete client.result;
    }
    for (const [key, demand] of this.demands)
      if (demand.until < now - 15000) this.demands.delete(key);
  }
  private live(sessionId: string): Client[] {
    return [...this.clients.values()].filter((client) => client.sessionId === sessionId);
  }
  hasLiveClient(sessionId: string): boolean {
    this.prune();
    return this.live(sessionId).length > 0;
  }
  poll(value: unknown): { wanted: boolean; requestId?: string } {
    this.prune();
    const data = record(value);
    const instanceId = identifier(data.instanceId);
    const sessionId = identifier(data.sessionId);
    if (
      !Number.isSafeInteger(data.revision) ||
      Number(data.revision) < 0 ||
      typeof data.supported !== 'boolean' ||
      (data.branchId !== null && typeof data.branchId !== 'string')
    )
      throw new Error('Invalid Pi current heartbeat');
    let client = this.clients.get(instanceId);
    if (!client || client.sessionId !== sessionId) {
      client = {
        instanceId,
        sessionId,
        revision: Number(data.revision),
        branchId: data.branchId as string | null,
        supported: data.supported,
        seen: this.now(),
      };
    } else {
      client.revision = Number(data.revision);
      client.branchId = data.branchId as string | null;
      client.supported = data.supported;
      client.seen = this.now();
    }
    // Reinsert on activity (including session switches) so the bounded map evicts the least recently seen client.
    this.clients.delete(instanceId);
    this.clients.set(instanceId, client);
    while (this.clients.size > 64) this.clients.delete(this.clients.keys().next().value ?? '');
    const specific = this.demands.get(this.demandKey(sessionId, instanceId));
    let demand =
      specific &&
      specific.until >= this.now() &&
      specific.sessionId === sessionId &&
      specific.instanceId === instanceId
        ? specific
        : undefined;
    if (!demand) {
      const unscoped = this.demands.get(this.demandKey(sessionId));
      if (
        unscoped &&
        unscoped.until >= this.now() &&
        unscoped.sessionId === sessionId &&
        unscoped.instanceId === undefined &&
        this.live(sessionId).length === 1
      )
        demand = unscoped;
    }
    if (!client.supported || !demand) return { wanted: false };
    const result = client.result;
    const wanted = result?.requestId !== demand.id || result.revision !== client.revision;
    return { wanted, ...(wanted ? { requestId: demand.id } : {}) };
  }
  view(sessionId: string, instanceId?: string, since?: string, refresh = false): PiCurrentView {
    identifier(sessionId);
    this.prune();
    const live = this.live(sessionId);
    const now = this.now();
    const unscopedKey = this.demandKey(sessionId);
    const requestedInstanceId = instanceId || undefined;
    // A single live instance owns unqualified views, so switching between an explicit and an
    // implicit view of that instance keeps one demand instead of racing two request ids.
    const targetInstanceId =
      requestedInstanceId ?? (live.length === 1 ? live[0]?.instanceId : undefined);
    let demandKey =
      targetInstanceId !== undefined ? this.demandKey(sessionId, targetInstanceId) : unscopedKey;
    let demand = this.demands.get(demandKey);
    if (
      demand &&
      !refresh &&
      demand.until >= now &&
      demand.sessionId === sessionId &&
      demand.instanceId === targetInstanceId
    ) {
      demand.until = now + 5000;
    } else {
      demand = undefined;
      if (!refresh && live.length === 1 && targetInstanceId !== undefined) {
        // Adopt a demand created before the instance registered (or by an unqualified view).
        const unscoped = this.demands.get(unscopedKey);
        if (
          unscoped &&
          unscoped.until >= now &&
          unscoped.sessionId === sessionId &&
          unscoped.instanceId === undefined
        ) {
          demand = unscoped;
          this.demands.delete(unscopedKey);
          demand.instanceId = targetInstanceId;
          demand.until = now + 5000;
          demandKey = this.demandKey(sessionId, targetInstanceId);
        }
      }
      if (!demand) {
        demand = {
          id: randomUUID(),
          sessionId,
          until: now + 5000,
          instanceId: targetInstanceId,
        };
      }
    }
    // Reinsert on use so the bounded map evicts the least recently viewed demand.
    this.demands.delete(demandKey);
    this.demands.set(demandKey, demand);
    while (this.demands.size > 32) this.demands.delete(this.demands.keys().next().value ?? '');
    const base = {
      sessionId,
      instances: live.map(({ instanceId: id, branchId }) => ({ instanceId: id, branchId })),
    };
    if (!live.length) return { ...base, state: 'offline' };
    if (!requestedInstanceId && live.length > 1) return { ...base, state: 'conflict' };
    const client = requestedInstanceId
      ? live.find((item) => item.instanceId === requestedInstanceId)
      : live[0];
    if (!client) return { ...base, state: 'offline' };
    if (!client.supported) return { ...base, state: 'unsupported', instanceId: client.instanceId };
    const result = client.result;
    if (!result || result.requestId !== demand.id || result.revision !== client.revision)
      return { ...base, state: 'waiting', instanceId: client.instanceId };
    if (result.error)
      return { ...base, state: 'error', instanceId: client.instanceId, error: result.error };
    if (!result.snapshot) return { ...base, state: 'waiting', instanceId: client.instanceId };
    return {
      ...base,
      state: 'ready',
      instanceId: client.instanceId,
      snapshotId: result.id,
      ...(since === result.id ? { unchanged: true } : { snapshot: result.snapshot }),
    };
  }
  /** Read an already received snapshot without creating a new demand or refreshing it. */
  cachedSnapshot(
    sessionId: string,
    instanceId?: string,
    options: { current?: boolean } = {},
  ): { snapshotId: string; snapshot: PiNativeContext } | undefined {
    identifier(sessionId);
    this.prune();
    const live = this.live(sessionId);
    const client = instanceId
      ? live.find((item) => item.instanceId === instanceId)
      : live.length === 1
        ? live[0]
        : undefined;
    const result = client?.result;
    if (!result?.snapshot) return undefined;
    if (options.current !== false) {
      // A heartbeat that advanced the revision or branch invalidates the old snapshot as a
      // current baseline; the previous bytes stay readable only when addressed by snapshotId.
      if (!client?.supported || result.error) return undefined;
      if (result.revision !== client.revision) return undefined;
      if (result.snapshot.branchId !== client.branchId) return undefined;
    }
    return { snapshotId: result.id, snapshot: result.snapshot };
  }
  publish(value: unknown): void {
    this.prune();
    const data = record(value);
    const instanceId = identifier(data.instanceId);
    const sessionId = identifier(data.sessionId);
    const demand = [...this.demands.values()].find(
      (item) => item.sessionId === sessionId && item.id === data.requestId,
    );
    const client = this.clients.get(instanceId);
    if (!demand || demand.until < this.now()) throw new Error('Pi current expired request');
    if (
      !client ||
      client.sessionId !== sessionId ||
      (demand.instanceId !== undefined
        ? demand.instanceId !== instanceId
        : this.live(sessionId).length !== 1)
    )
      throw new Error('Pi current reply is not from the requested instance');
    if (data.revision !== client.revision) throw new Error('Pi current revision changed');
    if (typeof data.error === 'string' && data.error) {
      client.result = {
        requestId: demand.id,
        revision: client.revision,
        id: randomUUID(),
        bytes: 0,
        error: data.error.slice(0, 2000),
      };
      return;
    }
    const snapshot = record(data.snapshot);
    if (
      !Array.isArray(snapshot.messages) ||
      !Array.isArray(snapshot.tools) ||
      typeof snapshot.systemPrompt !== 'string' ||
      typeof snapshot.capturedAt !== 'string' ||
      !Number.isFinite(Date.parse(snapshot.capturedAt)) ||
      (snapshot.branchId !== null && typeof snapshot.branchId !== 'string')
    )
      throw new Error('Invalid Pi native context');
    if (snapshot.branchId !== client.branchId) throw new Error('Pi current branch changed');
    const bytes = Buffer.byteLength(JSON.stringify(snapshot));
    if (bytes > this.maxBytes) throw new Error('Pi current context exceeds the memory limit');
    client.result = {
      requestId: demand.id,
      revision: client.revision,
      id: randomUUID(),
      bytes,
      snapshot: snapshot as PiNativeContext,
    };
    let total = [...this.clients.values()].reduce(
      (sum, item) => sum + (item.result?.bytes ?? 0),
      0,
    );
    for (const item of [...this.clients.values()].sort((a, b) => a.seen - b.seen)) {
      if (total <= this.maxBytes) break;
      if (item === client) continue;
      total -= item.result?.bytes ?? 0;
      delete item.result;
    }
  }
}
