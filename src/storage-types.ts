import type { DatabaseSync } from 'node:sqlite';
import type { KnownAgentId } from './agent-registry.ts';
import type { AuditInfo } from './audit-turns.ts';
import { costCacheVersion, effectiveCostCacheVersion } from './cost.ts';
import type { modelUsageByDay, sumSessionCosts, sumUsage } from './cost-summary.ts';
import type { IntegritySegment, PiScanStamp } from './pi-integrity.ts';

export const piCostViewVersion = `${costCacheVersion}:model-usage-v2`;
export const sessionTotalsVersion = `${piCostViewVersion}:model-v4`;
export function getPiCostViewVersion(): string {
  return `${effectiveCostCacheVersion()}:model-usage-v2`;
}
export function getSessionTotalsVersion(): string {
  return `${getPiCostViewVersion()}:model-v4`;
}
/** Sessions read per lazy capture query while computing overview totals. */
export const costCaptureBatch = 32;
export const defaultBusyTimeoutMs = 1000;
export const initBusyTimeoutMs = 5000;

export type HomeSessionSort = 'requests' | 'tokens' | 'cost' | 'model' | 'updated';
export type HomeSortDirection = 'asc' | 'desc';

export type SessionCostTotal = ReturnType<typeof sumSessionCosts> &
  ReturnType<typeof sumUsage> & {
    modelUsage: ReturnType<typeof modelUsageByDay>;
    /** Normalized workspace directory (`cwd`) for home workspace-scoped overview filtering. */
    cwd?: string | null;
    /** Normalized agent kind (`pi`, `hermes`, ..., or `proxy`) for home agent-scoped overview filtering. */
    agent?: KnownAgentId | 'proxy';
  };

export type RequestBody = Record<string, unknown>;
export type CreateRecord = {
  id: string;
  sessionId?: string | null;
  branchId?: string | null;
  createdAt: string;
  request: RequestBody;
  forwardedRequest?: RequestBody;
  summary?: Record<string, unknown>;
  question?: AuditInfo | null;
};
export type CostSnapshot = {
  model: string;
  provider: string;
  timestamp: string;
  priceVersion: string;
  rates: { input: number; output: number; cacheRead: number; cacheWrite: number };
  amount: number;
  period: string;
};
export type Completion = {
  status: 'complete' | 'error' | 'interrupted';
  response: unknown;
  rawResponse?: string;
  error?: string | null;
  summary?: Record<string, unknown>;
};
/** What an offline Pi replay actually did. `recordId` is always the row that holds the reply. */
export type PiReplayOutcome =
  | { kind: 'pending' }
  | { kind: 'suppressed' }
  | { kind: 'existing'; recordId: string; complete: boolean }
  | { kind: 'saved'; recordId: string; status: 'complete' | 'error' | 'interrupted' };
export type PiSource = {
  id: string;
  sessionId: string;
  path: string;
  root: string;
  identity: string;
  status: string;
};
export type VerifiedPiRoot = { path: string; identity: string; configured: string };
export type PiCleanupDiscovery = { roots: VerifiedPiRoot[]; inspected: PiScanStamp[] };
export type PiCleanupProof = PiCleanupDiscovery & {
  sourcePath: string;
  revision: string;
  activity: Int32Array<SharedArrayBuffer>;
};
export type PiEntry = {
  id: string;
  parentId: string | null;
  type: string;
  timestamp: string | null;
  offset: number;
  raw: unknown;
};
/**
 * One active-generation entry as the cost and clone-identity queries need it. Every field comes
 * from `pi_entries` plus its `pi_costs` snapshot, so reading it never opens `pi_entry_bodies`.
 */
export type PiCostEntry = {
  id: string;
  parentId: string | null;
  type: string;
  timestamp: string | null;
  offset: number;
  /** SHA-256 of the original entry JSON text: the clone identity stored in `pi_entries.hash`. */
  contentHash: string;
  /** `{ message }` rebuilt from the projection, carrying only what cost parsing reads. */
  raw: { message: Record<string, unknown> };
  /** Pi provider ID recorded on the entry (assistant message or model_change). */
  provider?: string;
  cost?: CostSnapshot;
};
export type PiCheckpoint = {
  hash: string;
  /** The file is verified, but request records replace its duplicated history bodies. */
  requestOnly?: boolean;
  /** Native input has been fully converted into canonical request snapshots. */
  requestFormat?: 'requests';
  /** Lightweight source naming survives removal of duplicated entry bodies. */
  sessionName?: string | null;
  header?: Record<string, unknown>;
  line?: number;
  segments?: IntegritySegment[];
  segmentFingerprint?: string;
  verifiedFile?: unknown;
  /** Present only on a staging generation; records the active prefix it appends to. */
  staged?: { generation: number; offset: number; hash: string };
};
/** One entry shape shared by the full read and the paged read: `raw` plus its cost snapshot. */
export type PiEntryRow = PiEntry & { cost?: CostSnapshot };
export type PiCostBackfill = {
  sourceId: string;
  id: string;
  hash: string;
  snapshot: CostSnapshot;
};
export type PiHistoryBackfill = {
  costs: PiCostBackfill[];
  providers?: { sourceId: string; generation: number; id: string; provider: string }[];
  views: { sourceId: string; generation: number; offset: number; records: string }[];
  totals: { scope: string; fingerprint: string; summary: string; previous: string | null }[];
};
/**
 * One page of active-generation entries. `maxBytes` bounds the inflated UTF-8 payload, so a batch
 * stops before a body that would overflow it; a body that overflows on its own is still returned
 * as the only row, otherwise the cursor could never advance. `revision` names the snapshot the
 * page was read at and can be passed back as `expectedRevision`.
 */
export type PiEntryBatch = {
  rows: PiEntryRow[];
  /** Resume cursor for the next call; unchanged when the page returned no rows. */
  nextAfter: number;
  done: boolean;
  revision: string;
};
export type PiGeneration = {
  generation: number;
  offset: number;
  checkpoint: PiCheckpoint | null;
  active: boolean;
};
export type PiBatch = {
  sourceId: string;
  /** Sync checks again inside the write transaction, including requests arriving mid-import. */
  preferRequests?: boolean;
  generation: number;
  expectedOffset: number;
  offset: number;
  entries: PiEntry[];
  checkpoint?: PiCheckpoint;
};
export type PiMerge = {
  sourceId: string;
  generation: number;
  /** Active generation and prefix the staged rows were parsed from. */
  baseGeneration: number;
  baseOffset: number;
  baseHash: string;
};
export type PiSyncFailure = {
  root: string;
  path?: string;
  error?: string;
  status?: 'failed' | 'pending' | 'retrying';
  absent?: boolean;
  failedAt?: string;
  lastAttemptAt?: string;
};
/** 来源归属标记：只带 ID，整行由页面按需再取。 */
export type PiSourceRef = {
  id: string;
  sessionId: string;
  /** 同一会话有多个来源时不推测归属。 */
  conflict: boolean;
  hidden: boolean;
  hiddenBaselineEstablished: boolean;
};

export type PiSyncState = {
  phase: string;
  completed: number;
  total?: number;
  failed: number;
  error: string | null;
  failures?: PiSyncFailure[];
};
export type CheckpointState = { busy: boolean; log: number; checkpointed: number };
/** Typed maintenance view; the raw SQLite handle never leaves the storage worker. */
export type StorageMaintenance = {
  sampledAt: string;
  journalMode: string;
  synchronous: number;
  /** Bytes in the `-wal` companion file, 0 when it is absent or truncated. */
  walBytes: number;
  pageCount: number;
  pageSize: number;
  freelistCount?: number;
  autoVacuum?: number;
  /** Result of the most recent checkpoint attempt, not a fresh probe. */
  checkpoint: CheckpointState;
};

export type QueuedRecordWrite =
  | { method: 'create'; input: CreateRecord }
  | { method: 'complete'; id: string; input: Completion };

export type RecordSummary = {
  id: string;
  sessionId: string | null;
  branchId: string | null;
  createdAt: string;
  status: string;
  error: string | null;
  question: AuditInfo | null;
  summary: Record<string, unknown>;
};

export type Row = Record<string, unknown>;
export type RecordBodies = {
  request: number;
  forwarded_request: number;
  response: number | null;
  raw_response: number | null;
};
export type PrunePolicy = { before?: string; keepLatest?: number };
export type PruneResult = {
  deleted: number;
  retainedInProgress: number;
  retainedDeletionMarkers: number;
};

type JsonContainer = Record<string, unknown> | unknown[];

// 只看得懂审核提示词需要的文本形状：字符串或 {text} 数组。
export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/**
 * Independent copy of a restored JSON value: fresh containers, shared immutable leaves. Iterative so
 * a deeply nested body cannot overflow the stack the way a recursive copy would.
 */
export function cloneJson(value: unknown): unknown {
  const container = (item: unknown): JsonContainer | undefined =>
    item === null || typeof item !== 'object'
      ? undefined
      : Array.isArray(item)
        ? new Array(item.length)
        : {};
  const root = container(value);
  if (!root) return value;
  const pending: [JsonContainer, JsonContainer][] = [[value as JsonContainer, root]];
  while (pending.length) {
    const [source, target] = pending.pop() as [JsonContainer, JsonContainer];
    for (const key of Array.isArray(source) ? source.keys() : Object.keys(source)) {
      const item = (source as Record<string, unknown>)[key];
      const child = container(item);
      // `__proto__` stays a plain JSON key here, exactly as `restore` defines it.
      Object.defineProperty(target, key, {
        value: child ?? item,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      if (child) pending.push([item as JsonContainer, child]);
    }
  }
  return root;
}

/**
 * Whether a stored row holds the whole reply. A capture cut off at the 32 MiB limit still keeps a
 * response ID, so identity alone cannot prove that two calls hold the same complete transcript.
 */
export function completePiReply(
  summaryComplete: unknown,
  status: unknown,
  response: unknown,
): boolean {
  return (
    status === 'complete' &&
    summaryComplete !== false &&
    summaryComplete !== 0 &&
    response != null &&
    object(response).complete !== false
  );
}

// A legacy row may omit the flag. New writes also preserve an explicit false from the body.
export const completePiReplySql =
  "status='complete' AND json_extract(summary,'$.complete') IS NOT 0 AND response IS NOT NULL";

export function pruneSelection(policy: PrunePolicy): { sql: string; value: string | number } {
  const { before, keepLatest } = policy;
  if ((before === undefined) === (keepLatest === undefined))
    throw new Error('Prune needs exactly one of before or keepLatest');
  const finished = "SELECT id FROM records WHERE status <> 'in_progress'";
  if (before !== undefined) return { sql: `${finished} AND created_at < ?`, value: before };
  if (keepLatest === undefined || !Number.isSafeInteger(keepLatest) || keepLatest < 0)
    throw new Error('Invalid keepLatest');
  return {
    sql: `${finished} AND id NOT IN (${finished} ORDER BY created_at DESC, id DESC LIMIT ?)`,
    value: keepLatest,
  };
}

export function pruneResult(db: DatabaseSync, deleted: number): PruneResult {
  const unfinished = db
    .prepare("SELECT count(*) AS n FROM records WHERE status = 'in_progress'")
    .get();
  // Older databases of the same schema version may not have opened a writer since this table was added.
  const markerTable = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'deleted_requests'")
    .get();
  const markers = markerTable && db.prepare('SELECT count(*) AS n FROM deleted_requests').get();
  return {
    deleted,
    retainedInProgress: Number(unfinished?.n ?? 0),
    retainedDeletionMarkers: Number(markers?.n ?? 0),
  };
}
