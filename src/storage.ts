import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  type FSWatcher,
  lstatSync,
  openSync,
  realpathSync,
  statSync,
  watch,
} from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { setImmediate as immediate } from 'node:timers/promises';
import { type AuditInfo, auditFingerprint, auditInfo, auditSessionId } from './audit-turns.ts';
import { reconcileClonedHistorySteps } from './clone-usage.ts';
import { costCacheVersion, snapshotCapturedReply, snapshotPiReply } from './cost.ts';
import {
  type CostRecord,
  modelLabel,
  modelUsageByDay,
  providerLabel,
  reconcileSessionRecords,
  sumSessionCosts,
  sumUsage,
} from './cost-summary.ts';
import {
  HomeIndex,
  type HomeSessionDeleteKind,
  type HomeSessionRow,
  type HomeSessionView,
  trashRetentionMs,
} from './home-index.ts';
import {
  extractPiEntryProvider,
  projectedPiMessage,
  projectPiEntry,
} from './pi-entry-projection.ts';
import {
  type IntegritySegment,
  type PiScanStamp,
  piScanStamp,
  segmentFingerprint,
} from './pi-integrity.ts';
import {
  canonicalPiMessage,
  type PiRequestImport,
  recordedUsage,
  samePiRecordedReply,
} from './pi-reconstructed.ts';
import { isPiCapture, type PiReplayRecord, validPiRequestId } from './pi-request-journal.ts';
import { requestContext } from './protocol.ts';
import { compareContextText, compareRequestText, type RequestTextChange } from './request-diff.ts';
import {
  firstUserTitle,
  isTitleContinuation,
  readSourceTitle,
  titlePreview,
} from './session-title.ts';
import { jsonHash, projectRecordResponse } from './storage-codec.ts';
import { ContentStore } from './storage-content.ts';
import { type ComparisonEntry, compareManifests } from './storage-diff.ts';
import {
  isTransientStorageError,
  PiEntryBodyMissingError,
  PiRevisionMismatchError,
} from './storage-errors.ts';
import { validateLegacyVersionZero } from './storage-migration-legacy.ts';
import { assertNoPendingMigration } from './storage-migration-state.ts';
import {
  createStorageSchema,
  legacySchemaError,
  restartRecoveryError,
  storageSchemaVersion,
} from './storage-schema.ts';
import { type SnapshotEntry, SnapshotStore } from './storage-snapshots.ts';
import { isTemporaryWorkspace } from './temporary-workspace.ts';

const piCostViewVersion = `${costCacheVersion}:model-usage-v2`;
const sessionTotalsVersion = `${piCostViewVersion}:model-v1`;
/** Sessions read per lazy capture query while computing overview totals. */
const costCaptureBatch = 32;
export type HomeSessionSort = 'requests' | 'tokens' | 'cost' | 'model' | 'updated';
export type HomeSortDirection = 'asc' | 'desc';

type SessionCostTotal = ReturnType<typeof sumSessionCosts> &
  ReturnType<typeof sumUsage> & {
    modelUsage: ReturnType<typeof modelUsageByDay>;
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
type PiCostBackfill = {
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
  /** Result of the most recent checkpoint attempt, not a fresh probe. */
  checkpoint: CheckpointState;
};
const defaultBusyTimeoutMs = 1000;
const initBusyTimeoutMs = 5000;
type JsonContainer = Record<string, unknown> | unknown[];
// 只看得懂审核提示词需要的文本形状：字符串或 {text} 数组。
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}
/**
 * Independent copy of a restored JSON value: fresh containers, shared immutable leaves. Iterative so
 * a deeply nested body cannot overflow the stack the way a recursive copy would.
 */
function cloneJson(value: unknown): unknown {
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
function completePiReply(summaryComplete: unknown, status: unknown, response: unknown): boolean {
  return (
    status === 'complete' &&
    summaryComplete !== false &&
    summaryComplete !== 0 &&
    response != null &&
    object(response).complete !== false
  );
}

// A legacy row may omit the flag. New writes also preserve an explicit false from the body.
const completePiReplySql =
  "status='complete' AND json_extract(summary,'$.complete') IS NOT 0 AND response IS NOT NULL";

export type QueuedRecordWrite =
  | { method: 'create'; input: CreateRecord }
  | { method: 'complete'; id: string; input: Completion };

type Row = Record<string, unknown>;
type RecordBodies = {
  request: number;
  forwarded_request: number;
  response: number | null;
  raw_response: number | null;
};
type PrunePolicy = { before?: string; keepLatest?: number };
type PruneResult = {
  deleted: number;
  retainedInProgress: number;
  retainedDeletionMarkers: number;
};

function pruneSelection(policy: PrunePolicy): { sql: string; value: string | number } {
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

function pruneResult(db: DatabaseSync, deleted: number): PruneResult {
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

export class Storage {
  private unitLookup: StatementSync | undefined;
  private unitInsert: StatementSync | undefined;
  private readonly piUnitIds = new Map<string, number>();
  private piUnitScope: string | undefined;
  private db: DatabaseSync;
  private readonly content: ContentStore;
  private readonly snapshots: SnapshotStore;
  private readonly path: string;
  private lastCheckpoint: CheckpointState = { busy: false, log: -1, checkpointed: -1 };
  private homeIndex: HomeIndex | undefined;
  private readonly readOnly: boolean;
  private readonly homeWorker: boolean;
  private readonly hasPiProvider: boolean;
  private overviewRevision = 0;
  private writingBatch = false;
  private piHistoryBackfill: PiHistoryBackfill | undefined;
  private readonly totalsBatches = new Map<
    string,
    {
      sources: string;
      revision: number;
      homeRevision: string;
      iterator: Generator<void, SessionCostTotal[], void>;
    }
  >();
  private readonly costBatches = new Map<
    string,
    {
      sourceId: string;
      identity: boolean;
      generation: unknown;
      offset: unknown;
      after: number;
      rows: PiCostEntry[];
    }
  >();
  private readonly cloneIdentities = new Map<
    string,
    { generation: unknown; offset: unknown; records: { id: string; contentHash: string }[] }
  >();

  constructor(path: string, options: { readOnly?: boolean; home?: boolean } = {}) {
    this.readOnly = options.readOnly === true;
    this.homeWorker = options.home === true;
    if (this.readOnly) {
      assertNoPendingMigration(path);
      this.path = path;
      this.db = new DatabaseSync(path, { readOnly: true });
      try {
        this.db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100');
        this.schemaVersion();
        this.hasPiProvider = this.db
          .prepare('PRAGMA table_info(pi_entries)')
          .all()
          .some((column) => column.name === 'provider');
        this.content = new ContentStore(this.db);
        this.snapshots = new SnapshotStore(this.db, this.content);
      } catch (error) {
        this.db.close();
        throw error;
      }
      return;
    }
    const memory = path === ':memory:';
    if (!memory) assertNoPendingMigration(path);
    const existed = !memory && existsSync(path);
    if (this.homeWorker && !existed) throw new Error('Home index database is not initialized');
    if (!memory && !existed) {
      try {
        const fd = openSync(path, 'wx', 0o600);
        closeSync(fd);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    this.db = new DatabaseSync(path);
    this.path = path;
    try {
      this.db.exec('PRAGMA foreign_keys = ON');
      this.db.exec(`PRAGMA busy_timeout = ${this.homeWorker ? 250 : initBusyTimeoutMs}`);
      // 旧库必须在任何持久改动（journal_mode、建表、备份）之前就拒绝：打开失败不能顺手把
      // 用户的库改成 WAL，否则迁移前的原库已经不是打开前的样子。
      const version = this.schemaVersion();
      if (this.homeWorker && version === 0)
        throw new Error('Home index database is not initialized');
      // Only the primary connection creates the schema and repairs missing indexes.
      if (!this.homeWorker)
        this.transaction(() => {
          this.schemaVersion();
          // A database indexed by an earlier release may carry a narrower `pi_sources_session`.
          const index = this.db
            .prepare(
              "SELECT sql FROM sqlite_schema WHERE type='index' AND name='pi_sources_session'",
            )
            .get() as { sql: string | null } | undefined;
          if (index && !String(index.sql ?? '').includes(', id)'))
            this.db.exec('DROP INDEX pi_sources_session');
          createStorageSchema(this.db);
        });
      this.hasPiProvider = this.db
        .prepare('PRAGMA table_info(pi_entries)')
        .all()
        .some((column) => column.name === 'provider');
      this.content = new ContentStore(this.db);
      this.snapshots = new SnapshotStore(this.db, this.content);
      if (this.homeWorker) {
        // The primary worker has already installed the schema, seeded the index and enabled WAL.
        this.db.exec('PRAGMA synchronous = FULL');
        this.verifyJournaling();
        return;
      }
      // WAL lets a commit proceed while another connection reads; FULL keeps the durability
      // promise of the old rollback journal. In-memory databases report `memory` and are left
      // alone. The returned mode is verified instead of assumed.
      if (!memory) {
        const deadline = performance.now() + initBusyTimeoutMs;
        for (;;) {
          try {
            const mode = String(this.db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode);
            if (mode !== 'wal') throw new Error(`SQLite refused WAL journaling: ${mode}`);
            break;
          } catch (error) {
            // Competing first opens can return BUSY here without honoring busy_timeout.
            const remaining = deadline - performance.now();
            if (!isTransientStorageError(error) || remaining <= 0) throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(20, remaining));
          }
        }
      }
      this.db.exec('PRAGMA synchronous = FULL');
      this.db.exec('PRAGMA wal_autocheckpoint = 1000');
      this.db.exec(`PRAGMA busy_timeout = ${defaultBusyTimeoutMs}`);
      this.verifyJournaling();
      if (!memory) {
        chmodSync(path, 0o600);
        this.restrictJournalFiles();
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /**
   * 旧库在这里就拒绝：升级改成显式离线迁移，不再自动改库。只读判断，不写任何东西。
   * 返回时只可能是 0（全新建库）或当前版本。
   */
  private schemaVersion(): number {
    // Read user_version and sqlite_schema against one snapshot so a concurrent process cannot
    // commit the new schema between the two reads and make a fresh database look like version 0.
    return this.readTransaction(() => {
      const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
      if (version === storageSchemaVersion) return version;
      if (version > storageSchemaVersion)
        throw new Error(`Unsupported database version ${version}`);
      if (version !== 0) throw legacySchemaError(version);
      const empty =
        Number(
          this.db
            .prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")
            .get()?.n,
        ) === 0;
      if (empty) return version;
      // user_version = 0 但有表：是没记版本的旧库，不能当成新库在上面建新结构。
      validateLegacyVersionZero(this.db);
      throw legacySchemaError(0);
    });
  }

  /**
   * Bound SQLite's own lock wait by the remaining budget so a busy database cannot outlive
   * the caller's deadline. The connection default is restored afterwards.
   */
  private withBusyBudget<T>(budgetMs: number | undefined, run: () => T): T {
    if (budgetMs === undefined) return run();
    const previous = Number(this.db.prepare('PRAGMA busy_timeout').get()?.timeout);
    this.db.exec(
      `PRAGMA busy_timeout = ${Math.max(0, Math.min(Math.floor(budgetMs), initBusyTimeoutMs))}`,
    );
    try {
      return run();
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${previous}`);
    }
  }

  /**
   * Read several statements against one snapshot. WAL keeps `BEGIN` from blocking writers, and the
   * snapshot is what makes a paged read self-consistent while another connection appends.
   */
  private readTransaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // SQLite may already have rolled back.
      }
      throw error;
    }
  }

  private transaction<T>(fn: () => T, budgetMs?: number): T {
    if (this.writingBatch || this.db.isTransaction) return fn();
    return this.withBusyBudget(budgetMs, () => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // SQLite may already have rolled back (for example, INSERT OR ROLLBACK).
        }
        throw error;
      }
    });
  }

  private snapshot(
    body: RequestBody,
    scope: string,
    hashes?: PiRequestImport['unitHashes'],
    known?: Map<string, number>,
  ): number {
    this.unitLookup ??= this.db.prepare(
      'SELECT id, content FROM units WHERE scope = ? AND kind = ? AND hash = ?',
    );
    this.unitInsert ??= this.db.prepare(
      'INSERT INTO units (scope, kind, hash, content) VALUES (?, ?, ?, ?)',
    );
    const lookup = this.unitLookup;
    const insert = this.unitInsert;
    const entries: SnapshotEntry[] = Object.entries(body).map(([key, value]) => {
      if (
        (key !== 'messages' && key !== 'tools' && key !== 'input' && key !== 'system') ||
        !Array.isArray(value)
      )
        return [key, 'value', value];
      const ids = value.map((item: unknown, index) => {
        let json: string | undefined;
        const hint = key === 'messages' || key === 'tools' ? hashes?.[key]?.[index] : undefined;
        const serialize = () => {
          const text = JSON.stringify(item);
          if (text === undefined && hint !== undefined) {
            const error = new Error(
              'Pi request unit is no longer available; resend the full value',
            );
            error.name = 'PiImportUnitMissingError';
            throw error;
          }
          if (text === undefined) throw new TypeError('Request contains a non-JSON value');
          return text;
        };
        let hash = hint;
        if (hash === undefined) {
          json = serialize();
          hash = jsonHash(json);
        }
        if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid Pi request unit hash');
        const cacheKey = JSON.stringify([scope, key, hash]);
        const cached = known?.get(cacheKey);
        if (cached !== undefined) return cached;
        const candidates = lookup.all(scope, key, hash);
        let id: number | undefined;
        for (const candidate of candidates) {
          if (this.content.matches(Number(candidate.content), hash)) {
            id = Number(candidate.id);
            break;
          }
        }
        if (id === undefined) {
          json ??= serialize();
          if (hint !== undefined && jsonHash(json) !== hint)
            throw new Error('Pi request unit hash mismatch');
          id = Number(insert.run(scope, key, hash, this.content.put(json)).lastInsertRowid);
        }
        if (known && known.size >= 65536) known.clear();
        known?.set(cacheKey, id);
        return id;
      });
      return [key, 'refs', ids];
    });
    return this.snapshots.save(scope, JSON.stringify(entries));
  }

  private restoreEntries(
    entries: SnapshotEntry[],
    units = new Map<number, string>(),
    measureBytes = false,
  ): { body: RequestBody; bytes: number } {
    const result: RequestBody = {};
    const lookup = this.db.prepare('SELECT content FROM units WHERE id = ?');
    let bytes = measureBytes ? 2 : 0;
    for (const [index, [key, kind, value]] of entries.entries()) {
      if (measureBytes) {
        if (index > 0) bytes += 1;
        bytes += Buffer.byteLength(JSON.stringify(key)) + 1;
      }
      if (kind === 'value') {
        if (measureBytes) bytes += Buffer.byteLength(JSON.stringify(value));
        Object.defineProperty(result, key, {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } else {
        if (measureBytes) bytes += 2;
        const items = value.map((id, position) => {
          let text = units.get(id);
          if (text === undefined) {
            const row = lookup.get(id);
            if (!row) throw new Error(`Missing content unit ${id}`);
            text = this.content.read(Number(row.content));
            units.set(id, text);
          }
          if (measureBytes) {
            if (position > 0) bytes += 1;
            bytes += Buffer.byteLength(text, 'utf8');
          }
          // Parse separately so original and forwarded requests never share mutable objects.
          return JSON.parse(text) as unknown;
        });
        Object.defineProperty(result, key, {
          value: items,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
    }
    return { body: result, bytes };
  }

  private restore(
    snapshot: string | number,
    units = new Map<number, string>(),
    snapshotCache?: Map<number, { text: string; depth: number; scope: string }>,
  ): RequestBody {
    const entries = JSON.parse(
      this.snapshots.read(Number(snapshot), snapshotCache),
    ) as SnapshotEntry[];
    return this.restoreEntries(entries, units).body;
  }

  /**
   * The forwarded body is often the received one because nothing changed between proxy and
   * upstream. That snapshot is then restored once and copied, so a large body is parsed once
   * instead of twice while both versions stay independently mutable.
   */
  private restoreRequestPair(
    row: Row,
    measureForwardedBytes = false,
  ): {
    request: RequestBody;
    forwardedRequest: RequestBody;
    same: boolean;
    forwardedBytes: number;
  } {
    const units = new Map<number, string>();
    const snapshotCache = new Map<number, { text: string; depth: number; scope: string }>();
    const requestId = Number(row.request);
    const forwardedId = Number(row.forwarded_request);
    const same = forwardedId === requestId;
    const requestEntries = JSON.parse(
      this.snapshots.read(requestId, snapshotCache),
    ) as SnapshotEntry[];
    const restoredRequest = this.restoreEntries(
      requestEntries,
      units,
      same && measureForwardedBytes,
    );
    if (same) {
      return {
        request: restoredRequest.body,
        forwardedRequest: cloneJson(restoredRequest.body) as RequestBody,
        same: true,
        forwardedBytes: restoredRequest.bytes,
      };
    }
    const forwardedEntries = JSON.parse(
      this.snapshots.read(forwardedId, snapshotCache),
    ) as SnapshotEntry[];
    const restoredForwarded = this.restoreEntries(forwardedEntries, units, measureForwardedBytes);
    return {
      request: restoredRequest.body,
      forwardedRequest: restoredForwarded.body,
      same: false,
      forwardedBytes: restoredForwarded.bytes,
    };
  }

  private requestDeleted(id: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM deleted_requests WHERE id=?').get(id));
  }

  writeRecordBatch(writes: readonly QueuedRecordWrite[], budgetMs: number): void {
    const revision = this.overviewRevision;
    try {
      this.transaction(() => {
        this.writingBatch = true;
        try {
          for (const write of writes) {
            if (write.method === 'create') this.create(write.input);
            else this.complete(write.id, write.input);
          }
        } finally {
          this.writingBatch = false;
        }
      }, budgetMs);
    } catch (error) {
      this.overviewRevision = revision;
      throw error;
    }
  }

  create(input: CreateRecord, budgetMs?: number): void {
    this.transaction(() => {
      if (this.requestDeleted(input.id)) return;
      if (
        input.sessionId &&
        this.db
          .prepare("SELECT 1 FROM pi_sources WHERE session_id = ? AND status = 'cleaned'")
          .get(input.sessionId)
      )
        throw new Error('Pi session was cleaned');
      // A separate prefix prevents a session identifier from colliding with an anonymous request.
      const scope = input.sessionId == null ? `request:${input.id}` : `session:${input.sessionId}`;
      const request = this.snapshot(input.request, scope);
      const forwardedRequest = input.forwardedRequest ?? input.request;
      const forwarded =
        forwardedRequest === input.request ? request : this.snapshot(forwardedRequest, scope);
      this.db
        .prepare(
          'INSERT INTO records (id, session_id, branch_id, created_at, status, summary, request, forwarded_request, question) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          input.id,
          input.sessionId ?? null,
          input.branchId ?? null,
          input.createdAt,
          'in_progress',
          JSON.stringify(input.summary ?? {}),
          request,
          forwarded,
          input.question ? JSON.stringify(input.question) : null,
        );
    }, budgetMs);
    this.overviewRevision++;
  }

  /** Idempotent offline recovery. ACK only committed rows, never overwrite a wire capture. */
  replayPiRequest(input: PiReplayRecord): boolean {
    return this.replayPiRequestOutcome(input).kind !== 'pending';
  }

  /**
   * Same recovery as `replayPiRequest`, but reports what was found or written so the caller can
   * log the real outcome instead of inferring it from `persisted: true`.
   */
  replayPiRequestOutcome(input: PiReplayRecord): PiReplayOutcome {
    if (!validPiRequestId(input.id) || typeof input.sessionId !== 'string' || !input.sessionId)
      throw new Error('Invalid Pi replay identity');
    const canWrite =
      !this.readOnly &&
      input.request !== undefined &&
      Array.isArray(requestContext(input.request).messages) &&
      typeof input.createdAt === 'string' &&
      Number.isFinite(Date.parse(input.createdAt));
    const run = (): PiReplayOutcome => {
      // A deletion is a durable decision, not a failed write. ACK lets the journal drop it.
      if (this.requestDeleted(input.id)) return { kind: 'suppressed' };
      const row = this.db
        .prepare('SELECT session_id,status,summary,response FROM records WHERE id=?')
        .get(input.id);
      if (row && row.session_id !== input.sessionId) return { kind: 'pending' };
      const assistant = input.assistant;
      const responseId = typeof assistant?.responseId === 'string' ? assistant.responseId : null;
      const probeId = responseId ?? input.responseId;
      if (typeof probeId === 'string') {
        const confirmed = this.db
          .prepare(`SELECT id FROM records
      WHERE session_id=? AND json_extract(summary,'$.piRequestId')=?
      AND json_extract(summary,'$.responseId')=? AND ${completePiReplySql}`)
          .get(input.sessionId, input.id, probeId);
        // Report the row that actually holds the reply, not the Pi correlation ID.
        if (confirmed) return { kind: 'existing', recordId: String(confirmed.id), complete: true };
      }
      const summary = row ? object(JSON.parse(String(row.summary))) : {};
      const owned = summary.source === 'pi-offline';
      if (row && row.status !== 'in_progress' && row.response !== null) {
        const storedResponse =
          summary.complete === undefined ? JSON.parse(this.content.read(Number(row.response))) : {};
        const complete = completePiReply(summary.complete, row.status, storedResponse);
        // A probe alone cannot authorize dropping an archive based on an incomplete row.
        const hasFinalReply =
          assistant && assistant.stopReason !== 'error' && assistant.stopReason !== 'aborted';
        if (
          (!complete && (!input.request || hasFinalReply)) ||
          (typeof probeId === 'string' &&
            typeof summary.responseId === 'string' &&
            probeId !== summary.responseId)
        )
          return { kind: 'pending' };
        return { kind: 'existing', recordId: input.id, complete };
      }
      if (!canWrite || !input.request || typeof input.createdAt !== 'string')
        return { kind: 'pending' };
      if (row && !owned && !(row.status === 'interrupted' && row.response === null))
        return { kind: 'pending' };
      const model = assistant?.responseModel ?? assistant?.model ?? null;
      const usage = recordedUsage(assistant?.usage);
      const status =
        !assistant || assistant.stopReason === 'aborted'
          ? 'interrupted'
          : assistant.stopReason === 'error'
            ? 'error'
            : 'complete';
      const response = {
        model,
        messages: assistant ? [canonicalPiMessage(assistant)] : [],
        usage,
        raw: '',
        complete: status === 'complete',
      };
      const captures = this.db
        .prepare(`SELECT id,response,json_extract(summary,'$.responseId') AS reply_id FROM records
        WHERE session_id=? AND json_extract(summary,'$.piRequestId')=?
        AND json_extract(summary,'$.source') IS NOT 'pi-offline' AND ${completePiReplySql}`)
        .all(input.sessionId, input.id);
      // A replay carrying no assistant reply cannot improve on an already-complete wire capture
      // for the same Pi request ID; ACK it instead of writing a duplicate interrupted record.
      if (!assistant && captures.length > 0)
        return {
          kind: 'existing',
          recordId: String(captures[0]?.id),
          complete: true,
        };
      // Only a complete copy may stand in for the archived reply. A truncated capture that kept the
      // response ID is still a real attempt, so the archive must be written next to it.
      const matching = captures.find((capture) =>
        this.matchesPiReply(
          capture,
          responseId,
          response,
          responseId === null || capture.reply_id == null,
        ),
      );
      if (matching)
        return {
          kind: 'existing',
          recordId: String(matching.id),
          complete: true,
        };
      const replayProvider =
        (typeof input.provider === 'string' && input.provider.trim()
          ? input.provider.trim()
          : null) ??
        (typeof assistant?.provider === 'string' && assistant.provider.trim()
          ? assistant.provider.trim()
          : null);
      if (!row)
        this.create({
          id: input.id,
          sessionId: input.sessionId,
          branchId: input.branchId ?? null,
          createdAt: input.createdAt,
          request: input.request,
          summary: {
            source: 'pi-offline',
            piRequestId: input.id,
            ...(replayProvider ? { provider: replayProvider } : {}),
            ...(typeof input.cwd === 'string' && input.cwd.trim() ? { cwd: input.cwd.trim() } : {}),
            model: input.request.model,
            sessionName: input.sessionName,
            firstUser: firstUserTitle(requestContext(input.request).messages),
            complete: false,
          },
        });
      else if (row.status !== 'in_progress')
        this.db
          .prepare(
            "UPDATE records SET status='in_progress',error=NULL WHERE id=? AND response IS NULL",
          )
          .run(input.id);
      this.complete(input.id, {
        status,
        rawResponse: '',
        response,
        error: !assistant
          ? input.failure === undefined
            ? 'Pi exited before a final assistant message was saved'
            : `Pi request ended without a reply: ${input.failure}`
          : status === 'complete'
            ? null
            : String(assistant.errorMessage ?? 'Pi request interrupted'),
        summary: {
          source: 'pi-offline',
          ...(isPiCapture(input.piCapture) ? { piCapture: input.piCapture } : {}),
          responseModel: model,
          responseId: assistant?.responseId ?? null,
          usage,
          complete: status === 'complete',
          piOffline: true,
        },
      });
      // Confirm the row and its terminal state in this same call: `saved` must name real data.
      const written = this.db
        .prepare('SELECT status,response FROM records WHERE id=?')
        .get(input.id);
      if (!written || written.response === null)
        throw new Error('Pi replay finished without a stored reply');
      return { kind: 'saved', recordId: input.id, status };
    };
    return canWrite ? this.transaction(run) : this.readTransaction(run);
  }

  private matchesPiReply(
    row: Row,
    responseId: string | null,
    response: unknown,
    allowFallback = true,
  ): boolean {
    if (responseId !== null && row.reply_id === responseId) return true;
    if (!allowFallback || row.fallback_allowed === 0 || row.response == null) return false;
    try {
      return samePiRecordedReply(JSON.parse(this.content.read(Number(row.response))), response);
    } catch {
      // Unreadable old data cannot establish that two calls are the same.
      return false;
    }
  }

  private isEmptyInterruptedOfflineArchive(row: Row): boolean {
    if (row.status !== 'interrupted' || row.reply_id != null) return false;
    if (row.response == null) return true;
    try {
      const parsed = object(JSON.parse(this.content.read(Number(row.response))));
      return (
        parsed.complete !== true &&
        (!Array.isArray(parsed.messages) || parsed.messages.length === 0)
      );
    } catch {
      return false;
    }
  }

  /** Store a reconstructed Pi call in exactly the same snapshot/object format as captures. */
  importPiRequest(input: PiRequestImport): 'imported' | 'unchanged' | 'captured' {
    const [result] = this.importPiRequests([input]);
    if (!result) throw new Error('Pi request import returned no result');
    return result;
  }

  /** The importer yields between bounded batches so live writes can run first. */
  importPiRequests(
    inputs: readonly PiRequestImport[],
  ): Array<'imported' | 'unchanged' | 'captured'> {
    if (inputs.length > 16) throw new Error('Pi request import batch exceeds 16 calls');
    if (!inputs.length) return [];
    const scope = inputs[0]?.sessionId;
    if (scope !== this.piUnitScope) {
      this.piUnitIds.clear();
      this.piUnitScope = scope;
    }
    try {
      const results = this.transaction(() => {
        const replaced: RecordBodies[] = [];
        const results = inputs.map((input) =>
          this.importPiRequestRow(input, this.piUnitIds, replaced),
        );
        this.releaseRecordBodies(replaced);
        return results;
      });
      if (results.includes('imported')) this.overviewRevision++;
      return results;
    } catch (error) {
      this.piUnitIds.clear();
      throw error;
    }
  }

  private importPiRequestRow(
    input: PiRequestImport,
    units: Map<string, number>,
    replaced: RecordBodies[],
  ): 'imported' | 'unchanged' | 'captured' {
    const source = this.db
      .prepare("SELECT session_id FROM pi_sources WHERE id=? AND status<>'cleaned'")
      .get(input.sourceId);
    if (source?.session_id !== input.sessionId)
      throw new Error('Pi request source identity mismatch');
    const responseId = input.response.responseId;
    // Keep the exact ID lookup separate so SQLite can seek into the reply index instead of
    // scanning every capture in this session for each reconstructed request.
    // A truncated capture kept this response ID but cannot represent the whole reply, so the
    // reconstructed call is still imported and both copies stay readable.
    if (
      responseId !== null &&
      this.db
        .prepare(`SELECT 1 FROM records WHERE session_id=?
          AND COALESCE(json_extract(summary,'$.source'),'')<>'pi-history'
          AND json_extract(summary,'$.source') IS NOT 'pi-offline'
          AND json_extract(summary,'$.responseId')=? AND ${completePiReplySql} LIMIT 1`)
        .get(input.sessionId, responseId)
    )
      return 'captured';
    if (object(input.summary.piHistory).captureFallback !== false) {
      const createdMs = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(input.createdAt)
        ? Date.parse(input.createdAt)
        : Number.NaN;
      const candidates = Number.isFinite(createdMs)
        ? this.db
            .prepare(`SELECT response FROM records WHERE session_id=? AND branch_id IS ?
              AND COALESCE(json_extract(summary,'$.source'),'')<>'pi-history'
              AND json_extract(summary,'$.source') IS NOT 'pi-offline'
              ${responseId === null ? '' : "AND json_extract(summary,'$.responseId') IS NULL"}
              AND ${completePiReplySql}
              AND created_at BETWEEN ? AND ?
              AND abs(julianday(created_at)-julianday(?)) <= 30.0/86400`)
            .all(
              input.sessionId,
              input.branchId,
              new Date(createdMs - 31_000).toISOString(),
              new Date(createdMs + 31_000).toISOString(),
              input.createdAt,
            )
        : this.db
            .prepare(`SELECT response FROM records WHERE session_id=? AND branch_id IS ?
              AND COALESCE(json_extract(summary,'$.source'),'')<>'pi-history'
              AND json_extract(summary,'$.source') IS NOT 'pi-offline'
              ${responseId === null ? '' : "AND json_extract(summary,'$.responseId') IS NULL"}
              AND ${completePiReplySql}
              AND abs(julianday(created_at)-julianday(?)) <= 30.0/86400`)
            .all(input.sessionId, input.branchId, input.createdAt);
      if (candidates.some((row) => this.matchesPiReply(row, null, input.response)))
        return 'captured';
    }
    if (this.requestDeleted(input.id)) return 'unchanged';
    const existing = this.db
      .prepare(
        'SELECT summary,request,forwarded_request,response,raw_response FROM records WHERE id=?',
      )
      .get(input.id) as (RecordBodies & { summary: string }) | undefined;
    if (existing) {
      const summary = JSON.parse(String(existing.summary)) as Record<string, unknown>;
      if (summary.source !== 'pi-history')
        throw new Error('Pi reconstruction record identity collision');
      if (object(summary.piHistory).contentHash === input.contentHash) return 'unchanged' as const;
    }
    const request = this.snapshot(
      input.request,
      `session:${input.sessionId}`,
      input.unitHashes,
      units,
    );
    const projection = projectRecordResponse(input.response);
    this.db
      .prepare(`INSERT INTO records (id,session_id,branch_id,created_at,status,error,summary,request,forwarded_request,response,raw_response,raw_shared,response_model,response_usage)
        VALUES (?,?,?,?,?,?,?,?,?,?,NULL,0,?,?) ON CONFLICT(id) DO UPDATE SET
        branch_id=excluded.branch_id,created_at=excluded.created_at,status=excluded.status,error=excluded.error,
        summary=excluded.summary,request=excluded.request,forwarded_request=excluded.forwarded_request,
        response=excluded.response,raw_response=NULL,raw_shared=0,response_model=excluded.response_model,response_usage=excluded.response_usage`)
      .run(
        input.id,
        input.sessionId,
        input.branchId,
        input.createdAt,
        input.status,
        input.response.upstreamError,
        JSON.stringify(input.summary),
        request,
        request,
        this.content.put(JSON.stringify(input.response)),
        projection.model,
        projection.usage,
      );
    if (existing) {
      this.db.prepare('DELETE FROM request_costs WHERE record_id=?').run(input.id);
      replaced.push(existing);
    }
    const oldCost = this.db
      .prepare('SELECT snapshot FROM pi_costs WHERE source_id=? AND entry_id=? AND content_hash=?')
      .get(input.sourceId, input.entryId, input.entryHash);
    const cost = oldCost
      ? String(oldCost.snapshot)
      : (() => {
          const value = snapshotCapturedReply(
            input.summary.responseModel,
            input.summary.usage,
            input.createdAt,
          );
          return value ? JSON.stringify(value) : undefined;
        })();
    if (cost)
      this.db
        .prepare('INSERT OR IGNORE INTO request_costs(record_id,snapshot) VALUES(?,?)')
        .run(input.id, cost);
    this.clearOverviewSnapshot();
    return 'imported';
  }

  complete(id: string, completion: Completion, budgetMs?: number): void {
    const responseText = JSON.stringify(completion.response);
    if (responseText === undefined) throw new TypeError('Response must be JSON serializable');
    const rawShared =
      completion.response !== null &&
      typeof completion.response === 'object' &&
      !Array.isArray(completion.response) &&
      (completion.rawResponse === undefined
        ? typeof object(completion.response).raw === 'string'
        : object(completion.response).raw === completion.rawResponse);
    const projection = projectRecordResponse(completion.response);
    this.transaction(() => {
      const row = this.db
        .prepare('SELECT status, summary, created_at FROM records WHERE id = ?')
        .get(id);
      if (!row && this.requestDeleted(id)) return;
      if (row?.status !== 'in_progress') throw new Error(`Request ${id} is not in progress`);
      const summary = { ...object(JSON.parse(String(row.summary))), ...completion.summary };
      if (object(completion.response).complete === false) summary.complete = false;
      this.db
        .prepare(
          `UPDATE records SET status = ?, error = ?, summary = ?, response = ?, raw_response = ?,
          raw_shared = ?, response_model = ?, response_usage = ? WHERE id = ?`,
        )
        .run(
          completion.status,
          completion.error ?? null,
          JSON.stringify(summary),
          this.content.put(responseText),
          rawShared ? null : this.content.put(completion.rawResponse ?? ''),
          rawShared ? 1 : 0,
          projection.model,
          projection.usage,
          id,
        );
      const cost = snapshotCapturedReply(
        completion.summary?.responseModel,
        completion.summary?.usage,
        String(row.created_at),
      );
      if (cost)
        this.db
          .prepare('INSERT OR IGNORE INTO request_costs (record_id, snapshot) VALUES (?, ?)')
          .run(id, JSON.stringify(cost));
      if (
        summary.source === 'pi-offline' ||
        !completePiReply(summary.complete, completion.status, completion.response)
      )
        return;
      const identity = this.db
        .prepare('SELECT session_id,branch_id,created_at FROM records WHERE id=?')
        .get(id);
      if (identity?.session_id != null) {
        const responseId =
          typeof completion.summary?.responseId === 'string' ? completion.summary.responseId : null;
        const replaced = this.db
          .prepare(`SELECT id,response,json_extract(summary,'$.responseId') AS reply_id,
            json_extract(summary,'$.piHistory.captureFallback') AS fallback_allowed FROM records WHERE session_id=?
          AND json_extract(summary,'$.source')='pi-history' AND (
            (? IS NOT NULL AND json_extract(summary,'$.responseId')=?) OR (
              (json_extract(summary,'$.responseId') IS NULL OR ? IS NULL) AND branch_id IS ?
              AND abs(julianday(created_at)-julianday(?)) <= 30.0/86400))`)
          .all(
            String(identity.session_id),
            responseId,
            responseId,
            responseId,
            identity.branch_id == null ? null : String(identity.branch_id),
            String(identity.created_at),
          );
        const matching = replaced.filter((row) =>
          this.matchesPiReply(row, responseId, completion.response),
        );
        const redundant = matching.map((value) => String(value.id));
        if (redundant.length)
          this.db
            .prepare(
              "UPDATE records SET summary=json_set(summary,'$.piMergedHistoryIds',json(?)) WHERE id=?",
            )
            .run(JSON.stringify(redundant), id);
        if (typeof summary.piRequestId === 'string') {
          const archived = this.db
            .prepare(`SELECT id,status,response,json_extract(summary,'$.responseId') AS reply_id
              FROM records WHERE id=? AND session_id=? AND json_extract(summary,'$.source')='pi-offline'`)
            .get(summary.piRequestId, String(identity.session_id));
          if (
            archived &&
            (this.matchesPiReply(
              archived,
              responseId,
              completion.response,
              responseId === null || archived.reply_id == null,
            ) ||
              this.isEmptyInterruptedOfflineArchive(archived))
          )
            redundant.push(String(archived.id));
        }
        this.deleteRecordIds(redundant, false);
      }
    }, budgetMs);
    this.overviewRevision++;
  }

  private summary(row: Row) {
    const summary = JSON.parse(String(row.summary)) as Record<string, unknown>;
    if (typeof summary.complete !== 'boolean') summary.complete = row.status === 'complete';
    return {
      id: String(row.id),
      sessionId: row.session_id as string | null,
      branchId: row.branch_id as string | null,
      createdAt: String(row.created_at),
      status: String(row.status),
      error: row.error as string | null,
      // 审核请求的会话归属与目标摘要；普通请求为 null。
      question: row.question == null ? null : (JSON.parse(String(row.question)) as AuditInfo),
      summary,
    };
  }

  /** Read-only workers collect backfill. Writable connections use the callback's own transactions. */
  preparePiHistoryRead<T>(read: () => T): { result: T; backfill: PiHistoryBackfill } {
    const backfill: PiHistoryBackfill = { costs: [], views: [], totals: [] };
    if (!this.readOnly) return { result: read(), backfill };
    this.piHistoryBackfill = backfill;
    try {
      return { result: this.readTransaction(read), backfill };
    } finally {
      this.piHistoryBackfill = undefined;
    }
  }

  commitPiHistoryBackfill(backfill: PiHistoryBackfill): void {
    this.transaction(() => {
      const unchanged = this.commitPiCostBackfill(backfill.costs);
      if (!unchanged) return;
      if (backfill.providers?.length && this.hasPiProvider) {
        const update = this.db.prepare(
          'UPDATE pi_entries SET provider = ? WHERE source_id = ? AND generation = ? AND id = ? AND provider IS NULL',
        );
        for (const { sourceId, generation, id, provider } of backfill.providers)
          update.run(provider, sourceId, generation, id);
      }
      if (backfill.views.length) {
        // Do not publish a view for a generation that moved while the read was running.
        const write = this.db.prepare(`INSERT INTO pi_cost_views
          (source_id,generation,offset,version,records)
          SELECT s.id,g.generation,g.offset,?,? FROM pi_sources s JOIN pi_generations g
          ON g.source_id=s.id AND g.generation=s.active_generation
          WHERE s.id=? AND g.generation=? AND g.offset=?
          ON CONFLICT(source_id) DO UPDATE SET generation=excluded.generation,
          offset=excluded.offset,version=excluded.version,records=excluded.records
          WHERE pi_cost_views.generation IS NOT excluded.generation
             OR pi_cost_views.offset IS NOT excluded.offset
             OR pi_cost_views.version IS NOT excluded.version`);
        for (const { sourceId, generation, offset, records } of backfill.views)
          write.run(piCostViewVersion, records, sourceId, generation, offset);
      }
      if (backfill.totals.length) {
        // Preserve a newer calculation if the cached fingerprint changed after the read.
        const write = this.db.prepare(`INSERT INTO session_cost_totals (scope,fingerprint,summary)
          VALUES (?,?,?) ON CONFLICT(scope) DO UPDATE SET fingerprint=excluded.fingerprint,
          summary=excluded.summary WHERE session_cost_totals.fingerprint IS ?`);
        for (const { scope, fingerprint, summary, previous } of backfill.totals)
          write.run(scope, fingerprint, summary, previous);
      }
    });
  }

  /** Keep the first frozen cost and skip entries removed by a concurrent prune. */
  private commitPiCostBackfill(costs: PiCostBackfill[]): boolean {
    if (!costs.length) return true;
    const insert = this.db.prepare(`INSERT OR IGNORE INTO pi_costs
      (source_id, entry_id, content_hash, snapshot) SELECT ?, ?, ?, ? WHERE EXISTS (
        SELECT 1 FROM pi_entries WHERE source_id = ? AND id = ? AND hash = ?
      )`);
    const get = this.db.prepare(`SELECT snapshot FROM pi_costs
      WHERE source_id = ? AND entry_id = ? AND content_hash = ?`);
    let unchanged = true;
    for (const { sourceId, id, hash, snapshot } of costs) {
      const value = JSON.stringify(snapshot);
      if (
        Number(insert.run(sourceId, id, hash, value, sourceId, id, hash).changes) === 0 &&
        get.get(sourceId, id, hash)?.snapshot !== value
      )
        unchanged = false;
    }
    return unchanged;
  }

  private get deferCostWrites(): boolean {
    return this.readOnly || this.homeWorker;
  }

  private piCostWriter(sourceId: string) {
    if (this.deferCostWrites)
      return (id: string, hash: string, snapshot: CostSnapshot) => {
        this.piHistoryBackfill?.costs.push({ sourceId, id, hash, snapshot });
      };
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO pi_costs (source_id, entry_id, content_hash, snapshot) VALUES (?, ?, ?, ?)',
    );
    return (id: string, hash: string, snapshot: CostSnapshot) => {
      insert.run(sourceId, id, hash, JSON.stringify(snapshot));
    };
  }

  /** Atomically keep the first successful estimate, even after price catalog updates. */
  saveRequestCost(id: string, snapshot: CostSnapshot): CostSnapshot {
    const result = this.transaction(() => {
      this.db
        .prepare('INSERT OR IGNORE INTO request_costs (record_id, snapshot) VALUES (?, ?)')
        .run(id, JSON.stringify(snapshot));
      const row = this.db.prepare('SELECT snapshot FROM request_costs WHERE record_id = ?').get(id);
      if (!row) throw new Error('Failed to save request cost');
      return JSON.parse(String(row.snapshot)) as CostSnapshot;
    });
    this.overviewRevision++;
    return result;
  }

  /** The content hash distinguishes entries rewritten with the same pi entry ID. */
  savePiCost(
    sourceId: string,
    entryId: string,
    contentHash: string,
    snapshot: CostSnapshot,
  ): CostSnapshot {
    const result = this.transaction(() => {
      this.db
        .prepare(
          'INSERT OR IGNORE INTO pi_costs (source_id, entry_id, content_hash, snapshot) VALUES (?, ?, ?, ?)',
        )
        .run(sourceId, entryId, contentHash, JSON.stringify(snapshot));
      const source = this.db
        .prepare('SELECT session_id FROM pi_sources WHERE id = ?')
        .get(sourceId);
      this.db.prepare('DELETE FROM pi_cost_views WHERE source_id = ?').run(sourceId);
      this.db
        .prepare(
          `DELETE FROM session_cost_totals WHERE scope IN (?, ?, ?, ?, ?) OR scope LIKE 'clone:source:%'`,
        )
        .run(
          `source:${sourceId}`,
          `row:source:${sourceId}`,
          source ? `session:${String(source.session_id)}` : '',
          'clones:global',
          'clones:group',
        );
      const row = this.db
        .prepare(
          'SELECT snapshot FROM pi_costs WHERE source_id = ? AND entry_id = ? AND content_hash = ?',
        )
        .get(sourceId, entryId, contentHash);
      if (!row) throw new Error('Failed to save pi cost');
      return JSON.parse(String(row.snapshot)) as CostSnapshot;
    });
    this.overviewRevision++;
    return result;
  }

  list(sessionIds?: string[], persist = false, limit?: number) {
    const selectRows =
      this.db.prepare(`SELECT r.id, r.session_id, r.branch_id, r.created_at, r.status, r.error, r.summary,
        r.question,
        c.snapshot AS cost_snapshot, u.version AS unavailable_version,
        CASE WHEN c.record_id IS NULL AND (u.version IS NULL OR u.version <> ?) THEN r.response_model END AS actual_model,
        CASE WHEN c.record_id IS NULL AND (u.version IS NULL OR u.version <> ?) THEN r.response_usage END AS actual_usage
        FROM records r LEFT JOIN request_costs c ON c.record_id = r.id
        LEFT JOIN request_cost_unavailable u ON u.record_id = r.id
        ${sessionIds ? 'WHERE r.session_id IN (SELECT value FROM json_each(?))' : ''}
        ORDER BY r.created_at DESC, r.id DESC ${limit === undefined ? '' : 'LIMIT ?'}`);
    const readRows = () =>
      selectRows.all(
        ...(sessionIds
          ? [costCacheVersion, costCacheVersion, JSON.stringify(sessionIds)]
          : [costCacheVersion, costCacheVersion]),
        ...(limit === undefined ? [] : [limit]),
      );
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO request_costs (record_id, snapshot) VALUES (?, ?)',
    );
    const unavailable =
      this.db.prepare(`INSERT INTO request_cost_unavailable (record_id,version) VALUES (?,?)
      ON CONFLICT(record_id) DO UPDATE SET version=excluded.version`);
    const mapRow = (row: ReturnType<typeof readRows>[number]) => {
      const item = this.summary(row);
      let cost =
        row.cost_snapshot == null ? null : (JSON.parse(String(row.cost_snapshot)) as CostSnapshot);
      if (!cost && row.actual_model != null && row.actual_usage != null) {
        cost = snapshotCapturedReply(
          JSON.parse(String(row.actual_model)),
          JSON.parse(String(row.actual_usage)),
          item.createdAt,
        );
        if (cost && persist) insert.run(item.id, JSON.stringify(cost));
      }
      if (
        persist &&
        !cost &&
        item.status !== 'in_progress' &&
        row.unavailable_version !== costCacheVersion
      )
        unavailable.run(item.id, costCacheVersion);
      if (cost) item.summary.cost = cost;
      return item;
    };
    // 读路径不能抢写锁：列表刷新、页面加载只算不存，回填缓存留给费用汇总那条路径。
    if (!persist) return readRows().map(mapRow);
    return this.transaction(() => readRows().map(mapRow));
  }

  /**
   * 审核请求靠提示词里的 goal id 归属，同一次审核靠提示词指纹认：同 goal 的两次审核
   * 提示词几乎不会相同，而一次审核的几十上百个请求指纹一致。轮次写进 branch_id，
   * 页面因此能按「第几次审核」分开看。
   */
  auditBranchId(sessionId: string, info: AuditInfo, createdAt: string): string {
    const fingerprint = info.fingerprint ?? createdAt;
    const row = this.db
      .prepare(
        `SELECT branch_id AS branchId FROM records
        WHERE session_id = ? AND branch_id IS NOT NULL AND question IS NOT NULL
          AND json_extract(question, '$.fingerprint') = ?
        ORDER BY created_at LIMIT 1`,
      )
      .get(sessionId, fingerprint);
    return row ? String(row.branchId) : `${sessionId}:${createdAt}`;
  }

  private assignAudit(id: string, info: AuditInfo, createdAt: string): number {
    const sessionId = auditSessionId(info);
    // 先按已有记录算出轮次，再把自己写进去，否则自身会参与分组。
    const branchId = this.auditBranchId(sessionId, info, createdAt);
    const result = this.db
      .prepare('UPDATE records SET session_id = ?, branch_id = ?, question = ? WHERE id = ?')
      .run(sessionId, branchId, JSON.stringify(info), id);
    return Number(result.changes);
  }

  /** 已归到审核会话、但还没记提示词指纹的记录（早期按空档切轮次时写的）。 */
  private listAuditsMissingFingerprint() {
    return this.db
      .prepare(
        `SELECT id, created_at AS createdAt, request, question FROM records
        WHERE question IS NOT NULL AND json_extract(question, '$.fingerprint') IS NULL
        ORDER BY created_at, id`,
      )
      .all()
      .map((row) => ({
        id: String(row.id),
        createdAt: String(row.createdAt),
        request: this.restore(String(row.request)),
        question: true,
      }));
  }

  /** 没有会话头的请求；请求体在这里一并解出，只为抽出审核标记。 */
  private listUnassigned() {
    return this.db
      .prepare(
        `SELECT id, created_at AS createdAt, request FROM records
        WHERE session_id GLOB 'unassigned-*' ORDER BY created_at, id`,
      )
      .all()
      .map((row) => ({
        id: String(row.id),
        createdAt: String(row.createdAt),
        request: this.restore(String(row.request)),
        question: false,
      }));
  }

  /**
   * 早期版本把没有会话头的请求逐条记成 unassigned-*；这里补做归属。审核记录按提示词
   * 指纹重新认轮次，顺带修掉早期只按请求空档切轮次时并进来的多次审核。重复调用是幂等
   * 的（指纹已记下的直接跳过）；改的是会话归属，费用汇总随之失效。
   */
  backfillAudit(): number {
    return this.transaction(() => {
      let changed = 0;
      const stale = this.listAuditsMissingFingerprint();
      for (const row of [...this.listUnassigned(), ...stale]) {
        const messages = object(row.request).messages;
        const info = auditInfo(messages);
        if (!info) continue;
        const fingerprint = auditFingerprint(messages);
        if (!fingerprint) continue;
        info.fingerprint = fingerprint;
        const answer = this.assignAudit(row.id, info, row.createdAt);
        changed += row.question ? Math.max(answer, 1) : answer;
      }
      if (changed > 0) {
        this.clearOverviewSnapshot();
        this.db.exec("DELETE FROM session_cost_totals WHERE scope <> 'overview:snapshot'");
      }
      return changed;
    });
  }

  previousRecordId(id: string): string | undefined {
    const row = this.db
      .prepare(`SELECT p.id FROM records current
      JOIN records p ON p.session_id IS current.session_id
      WHERE current.id = ? AND (p.created_at, p.id) < (current.created_at, current.id)
      ORDER BY p.created_at DESC, p.id DESC LIMIT 1`)
      .get(id);
    return row ? String(row.id) : undefined;
  }

  comparePreviousRequest(id: string) {
    return this.readTransaction(() => {
      const select = this.db.prepare(`SELECT id, session_id, created_at, forwarded_request,
        json_extract(summary, '$.source') AS source FROM records WHERE id = ?`);
      const captured = (row: Row) =>
        row.forwarded_request != null && row.source !== 'pi-history' && row.source !== 'pi-offline';
      const current = select.get(id);
      if (!current) return undefined;
      if (!captured(current)) return { status: 'not-captured' as const };
      const previousId = current.session_id == null ? undefined : this.previousRecordId(id);
      const previous = previousId ? select.get(previousId) : undefined;
      if (!previous) return { status: 'no-previous' as const };
      const previousCreatedAt = String(previous.created_at);
      if (!captured(previous))
        return { status: 'previous-not-captured' as const, previousCreatedAt };

      let changes: RequestTextChange[] = [];
      let contextChanges: RequestTextChange[] = [];
      if (previous.forwarded_request !== current.forwarded_request) {
        const snapshotCache = new Map<number, { text: string; depth: number; scope: string }>();
        const prevEntries = JSON.parse(
          this.snapshots.read(Number(previous.forwarded_request), snapshotCache),
        ) as SnapshotEntry[];
        const currEntries = JSON.parse(
          this.snapshots.read(Number(current.forwarded_request), snapshotCache),
        ) as SnapshotEntry[];
        const unit = this.db.prepare('SELECT content FROM units WHERE id=?');
        const unitCache = new Map<number, string>();
        const readUnit = (unitId: number) => {
          let text = unitCache.get(unitId);
          if (text === undefined) {
            const row = unit.get(unitId);
            if (!row) throw new Error(`Missing content unit ${unitId}`);
            text = this.content.read(Number(row.content));
            unitCache.set(unitId, text);
          }
          return JSON.parse(text) as unknown;
        };
        changes = compareRequestText(prevEntries, currEntries, readUnit);
        const prevBody = this.restoreEntries(prevEntries, unitCache).body;
        const currBody = this.restoreEntries(currEntries, unitCache).body;
        if (
          prevBody &&
          currBody &&
          typeof prevBody === 'object' &&
          typeof currBody === 'object' &&
          !Array.isArray(prevBody) &&
          !Array.isArray(currBody)
        ) {
          contextChanges = compareContextText(
            requestContext(prevBody as Record<string, unknown>),
            requestContext(currBody as Record<string, unknown>),
          );
        }
      }
      return {
        status: 'compared' as const,
        previousId,
        previousCreatedAt,
        changes,
        contextChanges,
      };
    });
  }

  compareRequests(
    beforeId: string,
    afterId: string,
    version: 'original' | 'forwarded' = 'original',
  ) {
    return this.readTransaction(() => {
      const select = this.db.prepare(
        'SELECT id,session_id,request,forwarded_request FROM records WHERE id=?',
      );
      const before = select.get(beforeId),
        after = select.get(afterId);
      if (!before || !after) return undefined;
      if (
        before.session_id !== after.session_id ||
        (before.session_id === null && beforeId !== afterId)
      ) {
        const error = new Error('Request comparison requires the same session');
        error.name = 'RequestComparisonError';
        throw error;
      }
      const unit = this.db.prepare('SELECT hash FROM units WHERE id=?');
      const hashes = new Map<number, string>();
      const manifest = (row: Row): ComparisonEntry[] => {
        const id = Number(version === 'forwarded' ? row.forwarded_request : row.request);
        return (JSON.parse(this.snapshots.read(id)) as SnapshotEntry[]).map(
          ([key, kind, value]) => {
            if (kind === 'value') return [key, kind, value];
            return [
              key,
              kind,
              value.map((id) => {
                const saved = hashes.get(id);
                if (saved) return saved;
                const body = unit.get(id);
                if (!body) throw new Error(`Missing content unit ${id}`);
                const hash = String(body.hash);
                hashes.set(id, hash);
                return hash;
              }),
            ];
          },
        );
      };
      return { beforeId, afterId, version, ...compareManifests(manifest(before), manifest(after)) };
    });
  }

  get(id: string) {
    return this.readTransaction(() => {
      const row = this.db.prepare('SELECT * FROM records WHERE id = ?').get(id);
      if (!row) return undefined;
      const { request, forwardedRequest } = this.restoreRequestPair(row);
      return {
        ...this.summary(row),
        request,
        forwardedRequest,
        ...this.decodeResponse(row, true),
      };
    });
  }

  /** Like get(), but skips the inflated raw response that only the raw view needs. */
  getDetail(id: string) {
    return this.readTransaction(() => {
      const row = this.db
        .prepare(
          'SELECT id, session_id, branch_id, created_at, status, error, summary, request, forwarded_request, response, raw_shared, question FROM records WHERE id = ?',
        )
        .get(id);
      if (!row) return undefined;
      const bodies = this.restoreRequestPair(row, true);
      return {
        ...this.summary(row),
        request: bodies.request,
        forwardedRequest: bodies.forwardedRequest,
        forwardedSame: bodies.same,
        requestBodyBytes: bodies.forwardedBytes,
        ...this.decodeResponse(row, false),
      };
    });
  }

  /**
   * 正文只在需要完整记录时解压；`raw` 只在单独保存了原始流时读到（共享时正文里已经有）。
   */
  private decodeResponse(
    row: Row,
    includeRaw: boolean,
  ): { response: unknown; rawResponse?: string | null } {
    const response =
      row.response == null
        ? null
        : (JSON.parse(this.content.read(Number(row.response))) as unknown);
    if (!includeRaw) return { response };
    if (Number(row.raw_shared) === 1) {
      const raw = object(response).raw;
      if (typeof raw !== 'string')
        throw new Error('Shared raw response requires a string response.raw');
      return { response, rawResponse: raw };
    }
    return {
      response,
      rawResponse: row.raw_response == null ? null : this.content.read(Number(row.raw_response)),
    };
  }

  /** Status only: detail caching needs the stored state without loading the record. */
  recordStatus(id: string): string | undefined {
    const row = this.db.prepare('SELECT status FROM records WHERE id = ?').get(id);
    return row ? String(row.status) : undefined;
  }

  delete(id: string): boolean {
    return this.transaction(() => this.deleteRecordIds([id]) > 0);
  }

  /** Count the same selection as pruneRecords without opening a writable database. */
  static previewPrune(path: string, policy: PrunePolicy): PruneResult {
    using db = new DatabaseSync(path, { readOnly: true });
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
    if (version > storageSchemaVersion) throw new Error(`Unsupported database version ${version}`);
    if (version !== storageSchemaVersion) throw legacySchemaError(version);
    db.exec('BEGIN');
    const { sql, value } = pruneSelection(policy);
    const row = db.prepare(`SELECT count(*) AS n FROM (${sql})`).get(value);
    return pruneResult(db, Number(row?.n ?? 0));
  }

  /** Delete only finished records and invalidate the affected cost snapshots. */
  pruneRecords(policy: PrunePolicy): PruneResult {
    const { sql, value } = pruneSelection(policy);
    return this.transaction(() => {
      const rows = this.db.prepare(sql).all(value);
      const deleted = this.deleteRecordIds(rows.map((row) => String(row.id)));
      return pruneResult(this.db, deleted);
    });
  }

  private deleteRecordIds(ids: readonly string[], suppressReplay = true): number {
    if (!ids.length) return 0;
    const mark = this.db.prepare(
      'INSERT OR IGNORE INTO deleted_requests(id) SELECT id FROM records WHERE id=?',
    );
    // Deleting an attempt also suppresses its shared terminal archive, not other wire attempts.
    const markPi = this.db.prepare(`INSERT OR IGNORE INTO deleted_requests(id)
      SELECT json_extract(summary,'$.piRequestId') FROM records WHERE id=?
      AND json_type(summary,'$.piRequestId')='text'`);
    const markHistory = this.db.prepare(`INSERT OR IGNORE INTO deleted_requests(id)
      SELECT merged.value FROM records, json_each(records.summary,'$.piMergedHistoryIds') merged
      WHERE records.id=? AND merged.type='text'`);
    const remove = this.db.prepare(
      'DELETE FROM records WHERE id=? RETURNING request,forwarded_request,response,raw_response',
    );
    const deleted: RecordBodies[] = [];
    for (const id of ids) {
      if (suppressReplay) {
        mark.run(id);
        markPi.run(id);
        markHistory.run(id);
      }
      const row = remove.get(id) as RecordBodies | undefined;
      if (row) deleted.push(row);
    }
    if (deleted.length) {
      this.clearOverviewSnapshot();
      this.releaseRecordBodies(deleted);
    }
    return deleted.length;
  }

  private releaseRecordBodies(records: readonly RecordBodies[]): void {
    if (!records.length) return;
    const { units, bodies } = this.snapshots.release(
      records.flatMap((row) => [row.request, row.forwarded_request]),
    );
    if (units.length) {
      const released = this.db
        .prepare(`DELETE FROM units WHERE id IN (SELECT value FROM json_each(?))
          AND NOT EXISTS(SELECT 1 FROM refs WHERE unit_id=units.id) RETURNING content`)
        .all(JSON.stringify(units));
      if (released.length) this.piUnitIds.clear();
      for (const row of released) bodies.push(Number(row.content));
    }
    for (const row of records) {
      if (row.response !== null) bodies.push(row.response);
      if (row.raw_response !== null) bodies.push(row.raw_response);
    }
    this.content.release(bodies);
  }

  private collectGarbage(): void {
    this.piUnitIds.clear();
    const units = this.snapshots.collect();
    this.db
      .prepare(
        'DELETE FROM units WHERE id IN (SELECT value FROM json_each(?)) AND NOT EXISTS(SELECT 1 FROM refs WHERE refs.unit_id=units.id)',
      )
      .run(JSON.stringify(units));
    this.content.collect();
  }

  putPiPayload(key: string, body: string, at: number, budgetMs?: number): void {
    if (!/^[a-f0-9]{16}$/.test(key) || !Number.isFinite(at))
      throw new Error('Invalid raw payload key or time');
    this.transaction(() => {
      const existing = this.db.prepare('SELECT body FROM pi_payloads WHERE key=?').get(key);
      if (existing && this.content.read(Number(existing.body)) !== body)
        throw new Error('Raw payload key collision');
      const content = existing ? Number(existing.body) : this.content.put(body);
      this.db
        .prepare(`INSERT INTO pi_payloads(key,body,created_at) VALUES(?,?,?)
        ON CONFLICT(key) DO UPDATE SET created_at=max(excluded.created_at,pi_payloads.created_at+1)`)
        .run(key, content, at);
    }, budgetMs);
  }

  readPiPayload(key: string): string | undefined {
    if (!/^[a-f0-9]{16}$/.test(key)) return undefined;
    const row = this.db.prepare('SELECT body FROM pi_payloads WHERE key=?').get(key);
    return row ? this.content.read(Number(row.body)) : undefined;
  }

  listPiPayloads(): { key: string; at: number }[] {
    return this.db
      .prepare('SELECT key,created_at FROM pi_payloads ORDER BY created_at DESC,key DESC')
      .all()
      .map((row) => ({ key: String(row.key), at: Number(row.created_at) }));
  }

  deletePiPayloads(entries: readonly { key: string; at: number }[]): void {
    this.transaction(() => {
      const select = this.db.prepare('SELECT body FROM pi_payloads WHERE key=? AND created_at=?');
      const remove = this.db.prepare('DELETE FROM pi_payloads WHERE key=? AND created_at=?');
      const released: number[] = [];
      for (const { key, at } of entries) {
        const row = select.get(key, at);
        if (row) {
          remove.run(key, at);
          released.push(Number(row.body));
        }
      }
      this.content.release(released);
    });
  }

  /** Consistent snapshot of the whole database; the target file must not exist yet. */
  backupTo(target: string): void {
    this.db.prepare('VACUUM INTO ?').run(target);
  }

  recover(): number {
    return Number(
      this.db
        .prepare(
          "UPDATE records SET status = 'interrupted', error = ? WHERE status = 'in_progress'",
        )
        .run(restartRecoveryError).changes,
    );
  }

  bindPiRoot(path: string, identity: string, commit = true): boolean | 'changed' {
    const bind = () => {
      const existing = this.db.prepare('SELECT identity FROM pi_roots WHERE path = ?').get(path);
      if (existing?.identity === identity) return true;
      const changed = Boolean(
        existing || this.db.prepare('SELECT 1 FROM pi_sources WHERE root = ? LIMIT 1').get(path),
      );
      if (commit)
        this.db
          .prepare(`INSERT INTO pi_roots (path, identity) VALUES (?, ?)
            ON CONFLICT(path) DO UPDATE SET identity = excluded.identity`)
          .run(path, identity);
      // A replaced or previously unbound root may be scanned, but its first scan cannot prove
      // that sources from the previous root disappeared.
      return changed ? ('changed' as const) : true;
    };
    return commit ? this.transaction(bind) : bind();
  }

  putPiSource(source: PiSource): void {
    this.transaction(() => {
      const existing = this.db
        .prepare('SELECT session_id, identity, status FROM pi_sources WHERE id = ?')
        .get(source.id);
      if (
        existing &&
        (existing.session_id !== source.sessionId || existing.identity !== source.identity)
      )
        throw new Error('Pi source identity mismatch');
      if (existing?.status === 'cleaned') throw new Error('Pi source was cleaned');
      this.db
        .prepare(`INSERT INTO pi_sources (id, session_id, path, root, identity, status) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET path=excluded.path, root=excluded.root, status=excluded.status`)
        .run(source.id, source.sessionId, source.path, source.root, source.identity, source.status);
      this.db
        .prepare('INSERT OR IGNORE INTO pi_generations (source_id, generation) VALUES (?, 0)')
        .run(source.id);
    });
  }

  private home(): HomeIndex {
    this.homeIndex ??= new HomeIndex(
      this.db,
      (session, resolveTitle) => this.buildHomeRows(session, resolveTitle),
      !this.readOnly && !this.homeWorker,
    );
    return this.homeIndex;
  }

  refreshHomeCache(limit = 4) {
    return this.home().refresh(limit);
  }

  requestHomeTitles(sessions: string[]): void {
    this.home().requestTitles(sessions);
  }

  refreshHomeSessions(sessions: string[]): void {
    this.home().refreshSessions(sessions);
  }

  deleteHomeSessions(
    input:
      | Array<{ sessionId: string; sourceId?: string | null; key?: string }>
      | {
          allMatching: true;
          query?: string;
          cwd?: string;
          kind?: HomeSessionDeleteKind;
          model?: string;
          provider?: string;
        },
  ): {
    deleted: string[];
    purged: Array<{ sessionId: string; sourceId: string; path: string }>;
    blocked: string[];
  } {
    this.home();
    const targets = Array.isArray(input)
      ? input
      : this.home().matchingSelectableTargets(
          input.query ?? '',
          'active',
          input.cwd ?? '',
          input.kind ?? 'all',
          input.model ?? '',
          input.provider ?? '',
        );
    const deleted: string[] = [];
    const purged: Array<{ sessionId: string; sourceId: string; path: string }> = [];
    const blocked: string[] = [];
    const touchedSessions = new Set<string>();
    const now = Date.now();
    const deletedAt = new Date(now).toISOString();
    const expiresAt = new Date(now + trashRetentionMs).toISOString();
    const compactSource = (
      source: Record<string, unknown> | undefined,
      fallback: { id: string; sessionId: string; path: string; root: string },
      conflict: boolean,
    ) => ({
      id: fallback.id,
      sessionId: fallback.sessionId,
      path: fallback.path,
      root: fallback.root,
      status: 'available',
      ...(typeof source?.replies === 'number' ? { replies: source.replies } : {}),
      ...(source?.temporary === true ? { temporary: true } : {}),
      conflict,
      hidden: false,
    });
    const recordDeletedRequests = (sessionId: string, preservePiHistory: boolean) => {
      const filter = preservePiHistory
        ? " AND COALESCE(json_extract(summary,'$.source'),'')<>'pi-history'"
        : '';
      this.db
        .prepare(
          `INSERT OR IGNORE INTO deleted_requests(id) SELECT id FROM records WHERE session_id=?${filter}`,
        )
        .run(sessionId);
      this.db
        .prepare(
          `INSERT OR IGNORE INTO deleted_requests(id)
          SELECT json_extract(summary,'$.piRequestId') FROM records WHERE session_id=?${filter}
          AND json_type(summary,'$.piRequestId')='text'`,
        )
        .run(sessionId);
      if (!preservePiHistory) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO deleted_requests(id)
            SELECT merged.value FROM records, json_each(records.summary,'$.piMergedHistoryIds') merged
            WHERE records.session_id=? AND merged.type='text'`,
          )
          .run(sessionId);
      }
    };
    const clearCostTotals = (sessionId: string, sourceId?: string) => {
      this.db
        .prepare(
          `DELETE FROM session_cost_totals WHERE scope IN (?, ?, ?, ?, ?) OR scope LIKE 'clone:source:%'`,
        )
        .run(
          sourceId ? `source:${sourceId}` : '',
          sourceId ? `row:source:${sourceId}` : '',
          `session:${sessionId}`,
          'clones:global',
          'clones:group',
        );
    };
    const upsertTrash = this.db.prepare(
      `INSERT INTO session_trash(key,kind,session_id,source_id,path,root,identity,summary,deleted_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET
        kind=excluded.kind,session_id=excluded.session_id,source_id=excluded.source_id,
        path=excluded.path,root=excluded.root,identity=excluded.identity,
        summary=excluded.summary,deleted_at=excluded.deleted_at,expires_at=excluded.expires_at`,
    );
    const upsertDeletedCost = this.db.prepare(
      `INSERT INTO deleted_session_costs(key,session_id,source_id,summary,deleted_at)
      VALUES(?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET
        session_id=excluded.session_id,source_id=excluded.source_id,
        summary=excluded.summary,deleted_at=excluded.deleted_at`,
    );
    let mutated = false;
    const deletedBodies: RecordBodies[] = [];
    const piBodyIds: number[] = [];
    const removeRecords = this.db.prepare(
      'DELETE FROM records WHERE session_id=? RETURNING request,forwarded_request,response,raw_response',
    );
    const readPiBodies = this.db.prepare('SELECT body FROM pi_entry_bodies WHERE source_id=?');
    this.transaction(() => {
      for (const target of targets) {
        const sessionId = target.sessionId;
        if (!sessionId) continue;
        const requestedSourceId =
          typeof target.sourceId === 'string' && target.sourceId ? target.sourceId : null;
        const activeSources = this.db
          .prepare(
            "SELECT id, session_id, path, root, identity, status FROM pi_sources WHERE session_id=? AND status<>'cleaned'",
          )
          .all(sessionId);
        const availableSources = activeSources.filter((row) => row.status === 'available');
        const matchedAvailable = requestedSourceId
          ? availableSources.find((row) => String(row.id) === requestedSourceId)
          : availableSources.length === 1
            ? availableSources[0]
            : undefined;
        const isConflictRow = Boolean(
          matchedAvailable &&
            activeSources.length > 1 &&
            requestedSourceId !== null &&
            target.key === `source:${requestedSourceId}`,
        );
        if (
          !isConflictRow &&
          this.db
            .prepare("SELECT 1 FROM records WHERE session_id=? AND status='in_progress'")
            .get(sessionId)
        ) {
          blocked.push(sessionId);
          continue;
        }
        if (matchedAvailable) {
          const sourceId = String(matchedAvailable.id);
          const key = isConflictRow ? `source:${sourceId}` : `session:${sessionId}`;
          const existingRow = this.db
            .prepare('SELECT summary FROM home_session_rows WHERE key=?')
            .get(key);
          const computedRows = existingRow ? undefined : this.buildHomeRows(sessionId, false);
          const snapshot = existingRow
            ? (JSON.parse(String(existingRow.summary)) as HomeSessionRow)
            : (computedRows?.find((row) => row.key === key) ??
              computedRows?.find((row) => row.sourceId === sourceId));
          const fallback = {
            id: sourceId,
            sessionId,
            path: String(matchedAvailable.path),
            root: String(matchedAvailable.root),
          };
          const sourceCwdRow = this.db
            .prepare(
              `SELECT NULLIF(TRIM(json_extract(g.checkpoint, '$.header.cwd')), '') AS cwd
              FROM pi_sources s JOIN pi_generations g
              ON g.source_id = s.id AND g.generation = s.active_generation
              WHERE s.id = ?`,
            )
            .get(sourceId) as { cwd?: string | null } | undefined;
          const snapshotCwd =
            (typeof snapshot?.cwd === 'string' && snapshot.cwd.trim()
              ? snapshot.cwd.trim()
              : null) ??
            (typeof sourceCwdRow?.cwd === 'string' && sourceCwdRow.cwd.trim()
              ? sourceCwdRow.cwd.trim()
              : null);
          const homeSnapshot: HomeSessionRow = snapshot
            ? {
                key,
                sessionId,
                sourceId,
                conflict: Boolean(snapshot.conflict),
                ...(snapshotCwd ? { cwd: snapshotCwd } : {}),
                sessionName: snapshot.sessionName ?? null,
                firstUser: snapshot.firstUser ?? null,
                ...(snapshot.titleResolved ? { titleResolved: true } : {}),
                ...(snapshot.piCapture ? { piCapture: snapshot.piCapture } : {}),
                question: snapshot.question ?? null,
                requests: snapshot.requests,
                interrupted: snapshot.interrupted,
                tokens: snapshot.tokens,
                tokenCount: snapshot.tokenCount,
                model: snapshot.model,
                updated: snapshot.updated,
                cost: snapshot.cost,
                source: compactSource(snapshot.source, fallback, Boolean(snapshot.conflict)),
                loomDeleted: true,
                trashKind: 'pi',
                deletedAt,
                expiresAt,
              }
            : {
                key,
                sessionId,
                sourceId,
                conflict: isConflictRow,
                ...(snapshotCwd ? { cwd: snapshotCwd } : {}),
                sessionName: null,
                firstUser: null,
                question: null,
                requests: 0,
                interrupted: 0,
                tokens: null,
                tokenCount: 0,
                model: null,
                updated: null,
                cost: { amount: 0, covered: 0, count: 0 },
                source: compactSource(undefined, fallback, isConflictRow),
                loomDeleted: true,
                trashKind: 'pi',
                deletedAt,
                expiresAt,
              };
          const costSnapshot = this.snapshotSessionCostTotal(
            key,
            sessionId,
            sourceId,
            isConflictRow,
          );
          if (costSnapshot.count > 0 || costSnapshot.amount > 0) {
            upsertDeletedCost.run(
              key,
              sessionId,
              sourceId,
              JSON.stringify(costSnapshot),
              deletedAt,
            );
          }
          if (!isConflictRow) {
            recordDeletedRequests(sessionId, true);
            for (const row of removeRecords.all(sessionId) as unknown as RecordBodies[])
              deletedBodies.push(row);
            this.db.prepare('DELETE FROM pi_hidden WHERE session_id=?').run(sessionId);
          }
          for (const row of readPiBodies.all(sourceId)) {
            if (row.body != null) piBodyIds.push(Number(row.body));
          }
          this.db.prepare('DELETE FROM pi_cost_views WHERE source_id=?').run(sourceId);
          this.db.prepare('DELETE FROM pi_costs WHERE source_id=?').run(sourceId);
          this.db.prepare('DELETE FROM pi_generations WHERE source_id=?').run(sourceId);
          clearCostTotals(sessionId, sourceId);
          this.db.prepare("UPDATE pi_sources SET status='cleaned' WHERE id=?").run(sourceId);
          upsertTrash.run(
            key,
            'pi',
            sessionId,
            sourceId,
            String(matchedAvailable.path),
            String(matchedAvailable.root),
            String(matchedAvailable.identity),
            JSON.stringify(homeSnapshot),
            deletedAt,
            expiresAt,
          );
          purged.push({ sessionId, sourceId, path: String(matchedAvailable.path) });
          touchedSessions.add(sessionId);
          mutated = true;
          continue;
        }
        // Loom-only session: move into the 7-day recycle bin so it can be restored before expiry.
        const key = `session:${sessionId}`;
        if (this.db.prepare('SELECT 1 FROM session_trash WHERE key=?').get(key)) continue;
        const hasRecords = Boolean(
          this.db.prepare('SELECT 1 FROM records WHERE session_id=? LIMIT 1').get(sessionId),
        );
        const missingSources = activeSources.filter((row) => row.status === 'missing');
        if (!hasRecords && !missingSources.length) continue;
        const existingRow = this.db
          .prepare('SELECT summary FROM home_session_rows WHERE key=?')
          .get(key);
        const computedRows = existingRow ? undefined : this.buildHomeRows(sessionId, false);
        const snapshot = existingRow
          ? (JSON.parse(String(existingRow.summary)) as HomeSessionRow)
          : computedRows?.find((row) => row.key === key);
        const homeSnapshot: HomeSessionRow = snapshot
          ? {
              ...snapshot,
              key,
              sessionId,
              loomDeleted: true,
              trashKind: 'loom',
              deletedAt,
              expiresAt,
            }
          : {
              key,
              sessionId,
              sourceId: null,
              conflict: false,
              sessionName: null,
              firstUser: null,
              question: null,
              requests: 0,
              interrupted: 0,
              tokens: null,
              tokenCount: 0,
              model: null,
              updated: null,
              cost: { amount: 0, covered: 0, count: 0 },
              loomDeleted: true,
              trashKind: 'loom',
              deletedAt,
              expiresAt,
            };
        const missingSourceId = missingSources.length === 1 ? String(missingSources[0]?.id) : null;
        const costSnapshot = this.snapshotSessionCostTotal(key, sessionId, missingSourceId, false);
        if (costSnapshot.count > 0 || costSnapshot.amount > 0) {
          upsertDeletedCost.run(
            key,
            sessionId,
            missingSourceId,
            JSON.stringify(costSnapshot),
            deletedAt,
          );
        }
        clearCostTotals(sessionId);
        upsertTrash.run(
          key,
          'loom',
          sessionId,
          null,
          null,
          null,
          null,
          JSON.stringify(homeSnapshot),
          deletedAt,
          expiresAt,
        );
        deleted.push(sessionId);
        touchedSessions.add(sessionId);
        mutated = true;
      }
      if (mutated) {
        this.clearOverviewSnapshot(false);
        if (deletedBodies.length) this.releaseRecordBodies(deletedBodies);
        if (piBodyIds.length) this.content.release(piBodyIds);
        this.home().refreshSessions([...touchedSessions]);
      }
    });
    if (mutated) this.overviewRevision++;
    return { deleted, purged, blocked };
  }

  getTrashedSession(lookup: { key?: string; sessionId?: string; sourceId?: string | null }):
    | {
        key: string;
        kind: 'loom' | 'pi';
        sessionId: string;
        sourceId: string | null;
        path: string | null;
        root: string | null;
        identity: string | null;
        summary: HomeSessionRow;
        deletedAt: string;
        expiresAt: string;
      }
    | undefined {
    const table = this.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_trash'")
      .get();
    if (!table) return undefined;
    const row = lookup.key
      ? this.db
          .prepare(
            'SELECT key,kind,session_id,source_id,path,root,identity,summary,deleted_at,expires_at FROM session_trash WHERE key=?',
          )
          .get(lookup.key)
      : lookup.sourceId
        ? this.db
            .prepare(
              'SELECT key,kind,session_id,source_id,path,root,identity,summary,deleted_at,expires_at FROM session_trash WHERE source_id=?',
            )
            .get(lookup.sourceId)
        : lookup.sessionId
          ? this.db
              .prepare(
                'SELECT key,kind,session_id,source_id,path,root,identity,summary,deleted_at,expires_at FROM session_trash WHERE session_id=? LIMIT 1',
              )
              .get(lookup.sessionId)
          : undefined;
    if (!row) return undefined;
    return {
      key: String(row.key),
      kind: row.kind === 'pi' ? 'pi' : 'loom',
      sessionId: String(row.session_id),
      sourceId: row.source_id === null ? null : String(row.source_id),
      path: row.path === null ? null : String(row.path),
      root: row.root === null ? null : String(row.root),
      identity: row.identity === null ? null : String(row.identity),
      summary: JSON.parse(String(row.summary)) as HomeSessionRow,
      deletedAt: String(row.deleted_at),
      expiresAt: String(row.expires_at),
    };
  }

  restoreTrashedSession(key: string, currentIdentity?: string): boolean {
    this.home();
    const restored = this.transaction(() => {
      const trashed = this.db
        .prepare('SELECT kind, session_id, source_id, identity FROM session_trash WHERE key=?')
        .get(key);
      if (!trashed) return false;
      const sessionId = String(trashed.session_id);
      this.clearOverviewSnapshot(false);
      this.db.prepare('DELETE FROM session_trash WHERE key=?').run(key);
      this.db.prepare('DELETE FROM deleted_session_costs WHERE key=?').run(key);
      if (trashed.kind === 'pi' && trashed.source_id !== null) {
        const sourceId = String(trashed.source_id);
        const sameIdentity = !currentIdentity || currentIdentity === String(trashed.identity);
        if (sameIdentity) {
          const updated = this.db
            .prepare(
              "UPDATE pi_sources SET status='available', active_generation=0 WHERE id=? AND status='cleaned'",
            )
            .run(sourceId);
          if (Number(updated.changes) > 0) {
            this.db
              .prepare('INSERT OR IGNORE INTO pi_generations (source_id, generation) VALUES (?, 0)')
              .run(sourceId);
          }
        } else {
          this.db.prepare("DELETE FROM pi_sources WHERE id=? AND status='cleaned'").run(sourceId);
        }
      } else {
        this.home().refreshSessions([sessionId]);
      }
      return true;
    });
    if (restored) this.overviewRevision++;
    return restored;
  }

  private purgeTrashEntriesInTransaction(
    items: Array<{ key: string; kind: string; sessionId: string }>,
    nowIso: string,
  ): { purged: string[]; blocked: string[] } {
    const deletedBodies: RecordBodies[] = [];
    const piBodyIds: number[] = [];
    const touchedSessions = new Set<string>();
    const purged: string[] = [];
    const blocked: string[] = [];
    const removeRecords = this.db.prepare(
      'DELETE FROM records WHERE session_id=? RETURNING request,forwarded_request,response,raw_response',
    );
    const readPiBodies = this.db.prepare('SELECT body FROM pi_entry_bodies WHERE source_id=?');
    for (const item of items) {
      const { key, kind, sessionId } = item;
      if (kind === 'loom') {
        if (
          this.db
            .prepare("SELECT 1 FROM records WHERE session_id=? AND status='in_progress'")
            .get(sessionId)
        ) {
          blocked.push(sessionId);
          continue;
        }
        const hasArchivedCost = Boolean(
          this.db.prepare('SELECT 1 FROM deleted_session_costs WHERE key=?').get(key),
        );
        if (!hasArchivedCost) {
          const missingForCost = this.db
            .prepare("SELECT id FROM pi_sources WHERE session_id=? AND status='missing'")
            .all(sessionId);
          const missingSourceId =
            missingForCost.length === 1 ? String(missingForCost[0]?.id) : null;
          const costSnapshot = this.snapshotSessionCostTotal(
            key,
            sessionId,
            missingSourceId,
            false,
          );
          if (costSnapshot.count > 0 || costSnapshot.amount > 0) {
            this.db
              .prepare(
                `INSERT INTO deleted_session_costs(key,session_id,source_id,summary,deleted_at)
                VALUES(?,?,?,?,?)
                ON CONFLICT(key) DO UPDATE SET
                  session_id=excluded.session_id,source_id=excluded.source_id,
                  summary=excluded.summary,deleted_at=excluded.deleted_at`,
              )
              .run(key, sessionId, missingSourceId, JSON.stringify(costSnapshot), nowIso);
          }
        }
        this.db
          .prepare(
            'INSERT OR IGNORE INTO deleted_requests(id) SELECT id FROM records WHERE session_id=?',
          )
          .run(sessionId);
        this.db
          .prepare(
            `INSERT OR IGNORE INTO deleted_requests(id)
            SELECT json_extract(summary,'$.piRequestId') FROM records WHERE session_id=?
            AND json_type(summary,'$.piRequestId')='text'`,
          )
          .run(sessionId);
        this.db
          .prepare(
            `INSERT OR IGNORE INTO deleted_requests(id)
            SELECT merged.value FROM records, json_each(records.summary,'$.piMergedHistoryIds') merged
            WHERE records.session_id=? AND merged.type='text'`,
          )
          .run(sessionId);
        for (const row of removeRecords.all(sessionId) as unknown as RecordBodies[])
          deletedBodies.push(row);
        const missingSources = this.db
          .prepare("SELECT id FROM pi_sources WHERE session_id=? AND status='missing'")
          .all(sessionId);
        for (const src of missingSources) {
          const sourceId = String(src.id);
          for (const row of readPiBodies.all(sourceId)) {
            if (row.body != null) piBodyIds.push(Number(row.body));
          }
          this.db.prepare('DELETE FROM pi_cost_views WHERE source_id=?').run(sourceId);
          this.db.prepare('DELETE FROM pi_costs WHERE source_id=?').run(sourceId);
          this.db.prepare('DELETE FROM pi_generations WHERE source_id=?').run(sourceId);
          this.db.prepare("UPDATE pi_sources SET status='cleaned' WHERE id=?").run(sourceId);
        }
        this.db.prepare('DELETE FROM pi_hidden WHERE session_id=?').run(sessionId);
        this.db
          .prepare(
            `DELETE FROM session_cost_totals WHERE scope IN (?, ?, ?) OR scope LIKE 'clone:source:%'`,
          )
          .run(`session:${sessionId}`, 'clones:global', 'clones:group');
      }
      this.db.prepare('DELETE FROM session_trash WHERE key=?').run(key);
      touchedSessions.add(sessionId);
      purged.push(key);
    }
    if (purged.length > 0) {
      this.clearOverviewSnapshot(false);
      if (deletedBodies.length) this.releaseRecordBodies(deletedBodies);
      if (piBodyIds.length) this.content.release(piBodyIds);
      this.home().refreshSessions([...touchedSessions]);
    }
    return { purged, blocked };
  }

  purgeTrashedSessions(
    input:
      | Array<{ sessionId: string; sourceId?: string | null; key?: string }>
      | {
          allMatching: true;
          query?: string;
          cwd?: string;
          kind?: HomeSessionDeleteKind;
          model?: string;
          provider?: string;
        },
  ): { purged: string[]; blocked: string[] } {
    this.home();
    const nowIso = new Date().toISOString();
    const result = this.transaction(() => {
      const targets = Array.isArray(input)
        ? input
        : this.home().matchingSelectableTargets(
            input.query ?? '',
            'trash',
            input.cwd ?? '',
            input.kind ?? 'all',
            input.model ?? '',
            input.provider ?? '',
          );
      const seen = new Set<string>();
      const items: Array<{ key: string; kind: string; sessionId: string }> = [];
      const byKey = this.db.prepare('SELECT key, kind, session_id FROM session_trash WHERE key=?');
      const bySource = this.db.prepare(
        'SELECT key, kind, session_id FROM session_trash WHERE source_id=?',
      );
      const bySession = this.db.prepare(
        'SELECT key, kind, session_id FROM session_trash WHERE session_id=? LIMIT 1',
      );
      for (const target of targets) {
        const row =
          (target.key ? byKey.get(target.key) : undefined) ??
          (target.sourceId ? bySource.get(target.sourceId) : undefined) ??
          (target.sessionId ? bySession.get(target.sessionId) : undefined);
        if (!row) continue;
        const key = String(row.key);
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({ key, kind: String(row.kind), sessionId: String(row.session_id) });
      }
      return this.purgeTrashEntriesInTransaction(items, nowIso);
    });
    if (result.purged.length > 0) this.overviewRevision++;
    return result;
  }

  purgeExpiredTrash(
    nowIso = new Date().toISOString(),
    limit = 50,
  ): { purged: number; remaining: number } {
    this.home();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      throw new Error('Invalid trash purge limit');
    let purgedCount = 0;
    const remaining = this.transaction(() => {
      const expired = this.db
        .prepare(
          'SELECT key, kind, session_id FROM session_trash WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT ?',
        )
        .all(nowIso, limit)
        .map((row) => ({
          key: String(row.key),
          kind: String(row.kind),
          sessionId: String(row.session_id),
        }));
      purgedCount = this.purgeTrashEntriesInTransaction(expired, nowIso).purged.length;
      return Number(
        this.db.prepare('SELECT COUNT(*) AS n FROM session_trash WHERE expires_at <= ?').get(nowIso)
          ?.n ?? 0,
      );
    });
    if (purgedCount > 0) this.overviewRevision++;
    return { purged: purgedCount, remaining };
  }

  homeSummaryPage(
    page: number,
    limit: number,
    sort: HomeSessionSort = 'updated',
    direction: HomeSortDirection = 'desc',
    query = '',
    view: HomeSessionView = 'active',
    cwd = '',
    model = '',
    provider = '',
  ) {
    const result = this.home().page(
      page,
      limit,
      sort,
      direction,
      query,
      view,
      cwd,
      model,
      provider,
    );
    if (!this.readOnly)
      this.requestHomeTitles(
        result.rows
          .filter((row) => row.titleNeedsContext && !row.titleResolved)
          .map((row) => row.sessionId),
      );
    return result;
  }

  sessionRecordPage(session: string, limit = 100, since?: string) {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > 1000)
      throw new Error('Invalid record page limit');
    return this.readTransaction(() => {
      const revision = this.home().revision(session);
      const total = Number(
        this.db.prepare('SELECT COUNT(*) AS n FROM records WHERE session_id=?').get(session)?.n ??
          0,
      );
      const cached = this.db
        .prepare('SELECT summary FROM home_session_rows WHERE session_id=?')
        .all(session);
      const home = cached.length === 1 ? object(JSON.parse(String(cached[0]?.summary))) : {};
      const firstUser = home.conflict === true ? null : titlePreview(home.firstUser);
      const unchanged = since === revision;
      const prioritizeHistory =
        since === undefined &&
        Boolean(
          this.db
            .prepare(`SELECT 1 FROM records WHERE session_id=?
            AND COALESCE(json_extract(summary,'$.piCapture'), '') NOT IN ('memory', 'standalone')
            UNION ALL SELECT 1 FROM pi_sources WHERE session_id=? AND status<>'cleaned' LIMIT 1`)
            .get(session, session),
        );
      return {
        firstUser,
        prioritizeHistory,
        revision,
        total,
        unchanged,
        limited: limit > 0 && total > limit,
        records: unchanged ? [] : this.list([session], false, limit || undefined),
      };
    });
  }

  private buildHomeRows(session: string, resolveTitle: boolean): HomeSessionRow[] {
    const compute = (): HomeSessionRow[] => {
      // On the auxiliary connection, read costs for the index and let the overview persist them.
      const records = this.list([session], !this.homeWorker);
      const ids = this.db
        .prepare("SELECT id FROM pi_sources WHERE session_id=? AND status<>'cleaned'")
        .all(session)
        .map((row) => String(row.id));
      const sources = ids.length ? this.listPiSources(ids) : [];
      const previousTitles = this.db
        .prepare('SELECT key,summary FROM home_session_rows WHERE session_id=?')
        .all(session);
      const deletedRows = this.db
        .prepare(
          'SELECT key,kind,summary,deleted_at,expires_at FROM session_trash WHERE session_id=?',
        )
        .all(session)
        .map((row) => ({
          key: String(row.key),
          kind: row.kind === 'pi' ? ('pi' as const) : ('loom' as const),
          row: {
            ...(JSON.parse(String(row.summary)) as HomeSessionRow),
            loomDeleted: true,
            trashKind: row.kind === 'pi' ? ('pi' as const) : ('loom' as const),
            deletedAt: String(row.deleted_at),
            expiresAt: String(row.expires_at),
          },
        }));
      if (
        sources.length === 1 &&
        this.db.prepare('SELECT 1 FROM pi_hidden WHERE session_id=?').get(session)
      )
        return [];
      const make = (
        items: typeof records,
        source: (typeof sources)[number] | undefined,
        conflict: boolean,
      ): HomeSessionRow => {
        const actual: Record<string, unknown>[] = items.map((item) => ({
          ...item.summary,
          branchId: item.branchId,
          createdAt: item.createdAt,
        }));
        const usage = sumUsage(actual);
        const sourceTokens =
          typeof source?.totalTokens === 'number' && source.totalTokens > 0
            ? source.totalTokens
            : null;
        const nonblank = (value: unknown): value is string =>
          typeof value === 'string' && value.trim().length > 0;
        const model =
          actual.map((item) => item.responseModel).find(nonblank) ??
          actual.map((item) => item.model).find(nonblank) ??
          (nonblank(source?.lastModel) ? source.lastModel : null);
        const usedModelMap = new Map<string, { model: string; provider: string }>();
        const recordUsedModel = (entry: CostRecord) => {
          const entryModel = modelLabel(entry);
          const entryProvider = providerLabel(entry);
          const pairKey = `${entryProvider}\0${entryModel}`;
          if (!usedModelMap.has(pairKey)) {
            usedModelMap.set(pairKey, { model: entryModel, provider: entryProvider });
          }
        };
        for (const item of actual) recordUsedModel(item);
        if (source && typeof source.id === 'string' && source.id) {
          const sourceMeta = this.db
            .prepare(
              `SELECT s.active_generation AS generation, g.offset
              FROM pi_sources s LEFT JOIN pi_generations g
              ON g.source_id = s.id AND g.generation = s.active_generation
              WHERE s.id = ?`,
            )
            .get(source.id) as { generation?: number; offset?: number } | undefined;
          const cachedView = sourceMeta
            ? (this.db
                .prepare(
                  'SELECT generation, offset, version, records FROM pi_cost_views WHERE source_id = ?',
                )
                .get(source.id) as
                | { generation?: number; offset?: number; version?: string; records?: string }
                | undefined)
            : undefined;
          if (
            cachedView &&
            cachedView.generation === sourceMeta?.generation &&
            cachedView.offset === sourceMeta?.offset &&
            cachedView.version === piCostViewVersion &&
            typeof cachedView.records === 'string'
          ) {
            const viewRecords = JSON.parse(cachedView.records) as CostRecord[];
            for (const entry of viewRecords) recordUsedModel(entry);
          } else if (sourceMeta && typeof sourceMeta.generation === 'number') {
            const providerCol = this.hasPiProvider ? ', provider' : '';
            const piEntries = this.db
              .prepare(
                `SELECT type, model, response_model${providerCol}
                FROM pi_entries
                WHERE source_id = ? AND generation = ?
                  AND (type = 'model_change' OR (type = 'message' AND role = 'assistant'))
                ORDER BY offset ASC`,
              )
              .all(source.id, sourceMeta.generation) as Array<{
              type?: string;
              model?: unknown;
              response_model?: unknown;
              provider?: unknown;
            }>;
            let activeProvider: string | undefined;
            for (const entry of piEntries) {
              const explicitProvider =
                typeof entry.provider === 'string' && entry.provider.trim()
                  ? entry.provider.trim()
                  : undefined;
              if (entry.type === 'model_change') {
                if (explicitProvider) activeProvider = explicitProvider;
                continue;
              }
              const provider = explicitProvider ?? activeProvider;
              if (explicitProvider) activeProvider = explicitProvider;
              recordUsedModel({
                ...(provider ? { provider } : {}),
                model:
                  typeof entry.response_model === 'string' && entry.response_model.trim()
                    ? entry.response_model
                    : entry.model,
              });
            }
          }
        }
        if (!usedModelMap.size && model) recordUsedModel({ model });
        const usedModels = [...usedModelMap.values()].sort(
          (a, b) => a.model.localeCompare(b.model) || a.provider.localeCompare(b.provider),
        );
        const updated =
          [items[0]?.createdAt, source?.updatedAt].filter(nonblank).sort().at(-1) ?? null;
        const costs = source ? object(source.sessionCosts) : sumSessionCosts([], actual);
        const key = conflict ? `source:${String(source?.id)}` : `session:${session}`;
        const previousRow = previousTitles.find((row) => row.key === key);
        const previous = object(previousRow ? JSON.parse(String(previousRow.summary)) : undefined);
        const candidates = actual.map((item) => titlePreview(item.firstUser)).filter(nonblank);
        const sourceTitle = titlePreview(source?.firstUser);
        if (sourceTitle) candidates.push(sourceTitle);
        const previousTitle = titlePreview(previous.firstUser);
        let firstUser =
          candidates.find((text) => !isTitleContinuation(text)) ??
          previousTitle ??
          candidates[0] ??
          null;
        let titleResolved =
          previous.titleResolved === true && (!previous.firstUser || previousTitle !== null);
        // Only sessions on a viewed page may open one request; a global metadata refresh must not scan bodies.
        if (!firstUser && !titleResolved && resolveTitle) {
          firstUser = readSourceTitle(source);
          if (!firstUser || isTitleContinuation(firstUser)) {
            const latest = items[0];
            const row =
              latest && this.db.prepare('SELECT request FROM records WHERE id=?').get(latest.id);
            const requestTitle = row
              ? firstUserTitle(requestContext(this.restore(String(row.request))).messages)
              : null;
            if (requestTitle && (!isTitleContinuation(requestTitle) || !firstUser))
              firstUser = requestTitle;
          }
          titleResolved = true;
        }
        const rowCwd =
          (nonblank(source?.cwd) ? source.cwd.trim() : null) ??
          actual
            .map((item) => item.cwd)
            .find(nonblank)
            ?.trim() ??
          (nonblank(previous.cwd) ? previous.cwd.trim() : null);
        return {
          key,
          sessionId: session,
          sourceId: source ? String(source.id) : null,
          conflict,
          ...(rowCwd ? { cwd: rowCwd } : {}),
          sessionName:
            actual.map((item) => item.sessionName).find(nonblank) ??
            (nonblank(source?.sessionName) ? source.sessionName : null),
          firstUser,
          ...(titleResolved ? { titleResolved: true } : {}),
          ...(!firstUser && !titleResolved && (items.length || source)
            ? { titleNeedsContext: true }
            : {}),
          question: items.find((item) => item.question)?.question ?? null,
          ...(isPiCapture(actual[0]?.piCapture) ? { piCapture: actual[0].piCapture } : {}),
          requests: items.length,
          interrupted: items.filter(
            (item) => item.status === 'interrupted' || item.status === 'error',
          ).length,
          tokens: usage.totalCount ? usage.totalTokens : sourceTokens,
          tokenCount: usage.totalCount,
          model,
          usedModels,
          updated,
          cost: {
            amount: Number(costs.amount ?? 0),
            covered: Number(costs.covered ?? 0),
            count: Number(costs.count ?? 0),
          },
          ...(source ? { source: { ...source, conflict, hidden: false } } : {}),
        };
      };
      const activeRows =
        sources.length <= 1
          ? records.length || sources.length
            ? [make(records, sources[0], false)]
            : []
          : [
              ...(records.length ? [make(records, undefined, false)] : []),
              ...sources.map((source) => make([], source, true)),
            ];
      if (!deletedRows.length) return activeRows;
      const trashedByKey = new Map(deletedRows.map((item) => [item.key, item]));
      const merged: HomeSessionRow[] = [];
      const seenKeys = new Set<string>();
      for (const row of activeRows) {
        const trashed = trashedByKey.get(row.key);
        if (trashed && trashed.kind === 'loom') {
          merged.push(trashed.row);
        } else {
          merged.push(row);
        }
        seenKeys.add(row.key);
      }
      for (const item of deletedRows) {
        if (!seenKeys.has(item.key)) merged.push(item.row);
      }
      return merged;
    };
    return this.deferCostWrites ? this.readTransaction(compute) : compute();
  }

  homeSessionPage(
    page: number,
    limit: number,
    sort: HomeSessionSort = 'updated',
    direction: HomeSortDirection = 'desc',
  ) {
    const tokenColumns =
      sort === 'tokens'
        ? `,
        SUM(CASE WHEN json_type(summary, '$.usage.prompt_tokens') IN ('integer', 'real')
          AND json_type(summary, '$.usage.completion_tokens') IN ('integer', 'real')
          THEN json_extract(summary, '$.usage.prompt_tokens') + json_extract(summary, '$.usage.completion_tokens')
          ELSE 0 END) AS tokens,
        SUM(CASE WHEN json_type(summary, '$.usage.prompt_tokens') IN ('integer', 'real')
          AND json_type(summary, '$.usage.completion_tokens') IN ('integer', 'real')
          THEN 1 ELSE 0 END) AS tokenCount`
        : '';
    const latestModel = (
      field: 'responseModel' | 'model',
    ) => `(SELECT json_extract(r.summary, '$.${field}') FROM records r
      WHERE r.session_id = records.session_id
        AND json_type(r.summary, '$.${field}') = 'text'
        AND trim(json_extract(r.summary, '$.${field}')) <> ''
      ORDER BY r.created_at DESC, r.id DESC LIMIT 1)`;
    const modelColumn =
      sort === 'model'
        ? `, COALESCE(${latestModel('responseModel')}, ${latestModel('model')}) AS model`
        : '';
    const cte = `WITH source_counts AS (
      SELECT session_id, COUNT(*) AS n FROM pi_sources WHERE status <> 'cleaned' GROUP BY session_id
    ), source_rows AS (
      SELECT s.id, s.session_id, c.n, s.active_generation AS generation,
        (SELECT g.offset FROM pi_generations g
          WHERE g.source_id = s.id AND g.generation = s.active_generation) AS offset
      FROM pi_sources s JOIN source_counts c ON c.session_id=s.session_id WHERE s.status <> 'cleaned'
    ), captured AS (
      SELECT session_id, MAX(created_at) AS updated, COUNT(*) AS requests${tokenColumns}${modelColumn}
      FROM records WHERE session_id IS NOT NULL GROUP BY session_id
    ), normal_ids AS (
      SELECT session_id FROM captured UNION SELECT session_id FROM source_rows WHERE n=1
    ), rows AS (
      SELECT n.session_id AS sessionId, s.id AS sourceId, 0 AS conflict,
        COALESCE(c.updated, '') AS updated,
        COALESCE(s.generation, '') AS generation, COALESCE(s.offset, '') AS offset,
        COALESCE(c.requests, 0) AS requests
      FROM normal_ids n LEFT JOIN source_rows s ON s.session_id=n.session_id AND s.n=1
      LEFT JOIN captured c ON c.session_id=n.session_id
      WHERE NOT (s.id IS NOT NULL AND EXISTS (SELECT 1 FROM pi_hidden h WHERE h.session_id=n.session_id))
      UNION ALL
      SELECT s.session_id, s.id, 1, '', s.generation, s.offset, 0 FROM source_rows s WHERE s.n>1
    )`;
    const sourceUpdated = `(SELECT MAX(e.timestamp) FROM pi_entries e
      WHERE e.source_id = rows.sourceId
        AND e.generation = rows.generation
        AND e.type = 'message' AND e.role = 'assistant')`;
    const sourceReplies = `(SELECT COUNT(*) FROM pi_entries e
      WHERE e.source_id = rows.sourceId
        AND e.generation = rows.generation
        AND e.type = 'message' AND e.role = 'assistant')`;
    const sourceTokens = `(SELECT SUM(e.total_tokens) FROM pi_entries e
      WHERE e.source_id = rows.sourceId
        AND e.generation = rows.generation
        AND e.type = 'message' AND e.role = 'assistant')`;
    const sourceModel = `(SELECT COALESCE(NULLIF(e.response_model, ''),
        NULLIF(e.model, '')) FROM pi_entries e
      WHERE e.source_id = rows.sourceId
        AND e.generation = rows.generation
        AND e.type = 'message' AND e.role = 'assistant'
        AND (NULLIF(e.response_model, '') IS NOT NULL OR NULLIF(e.model, '') IS NOT NULL)
      ORDER BY e.offset DESC LIMIT 1)`;
    const sortKeys: Record<HomeSessionSort, string> = {
      updated: `NULLIF(MAX(COALESCE(c.updated, ''), COALESCE(${sourceUpdated}, '')), '')`,
      requests: `MAX(COALESCE(c.requests, 0), COALESCE(${sourceReplies}, 0))`,
      tokens: `CASE WHEN COALESCE(c.tokenCount, 0) > 0 THEN c.tokens ELSE NULLIF(${sourceTokens}, 0) END`,
      cost: `CASE WHEN COALESCE(json_extract(t.summary, '$.covered'), 0) > 0
        THEN json_extract(t.summary, '$.amount') ELSE NULL END`,
      model: `COALESCE(c.model, ${sourceModel})`,
    };
    const order = direction === 'asc' ? 'ASC' : 'DESC';
    const sorted = this.db
      .prepare(
        `${cte} SELECT * FROM (
          SELECT rows.sessionId, rows.sourceId, rows.conflict,
            c.updated AS capturedUpdated, ${sortKeys[sort]} AS sortKey,
            COUNT(*) OVER () AS total
          FROM rows
          LEFT JOIN captured c ON rows.conflict = 0 AND c.session_id = rows.sessionId
          LEFT JOIN session_cost_totals t ON t.scope = CASE
            WHEN rows.conflict = 1 OR rows.requests = 0 THEN 'source:' || rows.sourceId
            ELSE 'session:' || rows.sessionId END
            -- 缓存总额只在算它的输入没变时可信：source 看 generation/offset，session 再看条数与最后时间。
            AND t.revision = rows.generation || ':' || rows.offset || ':' || rows.requests || ':' ||
              CASE WHEN rows.conflict = 1 OR rows.requests = 0 THEN '' ELSE rows.updated END
        ) ORDER BY (sortKey IS NULL) ASC, sortKey ${order}, capturedUpdated DESC, sessionId, sourceId
        LIMIT ? OFFSET ?`,
      )
      .all(limit, page * limit);
    const first = sorted[0];
    const total = first
      ? Number(first.total)
      : Number(this.db.prepare(`${cte} SELECT COUNT(*) AS total FROM rows`).get()?.total ?? 0);
    // 只有分页出现的少量行需要合并来源的最近回复时间。
    const sourceIds = sorted.flatMap((row) =>
      typeof row.sourceId === 'string' ? [row.sourceId] : [],
    );
    const updatedBySource = new Map<string, string>();
    if (sourceIds.length) {
      const placeholders = sourceIds.map(() => '?').join(',');
      const updated = this.db
        .prepare(
          `SELECT e.source_id AS sourceId, MAX(e.timestamp) AS updated FROM pi_entries e
          WHERE e.source_id IN (${placeholders})
            AND e.generation = (SELECT active_generation FROM pi_sources s WHERE s.id = e.source_id)
            AND e.type = 'message' AND e.role = 'assistant'
          GROUP BY e.source_id`,
        )
        .all(...sourceIds);
      for (const row of updated)
        if (typeof row.sourceId === 'string' && typeof row.updated === 'string')
          updatedBySource.set(row.sourceId, row.updated);
    }
    const hidden = this.db
      .prepare(`WITH counts AS (
        SELECT session_id, COUNT(*) AS n FROM pi_sources WHERE status <> 'cleaned' GROUP BY session_id
      ) SELECT s.id, s.session_id AS sessionId, s.path, s.status,
      1 AS hidden, (h.baseline_hash IS NOT NULL) AS hiddenBaselineEstablished
      FROM pi_hidden h JOIN pi_sources s ON s.session_id=h.session_id
      JOIN counts c ON c.session_id=s.session_id AND c.n=1
      WHERE s.status <> 'cleaned'`)
      .all();
    return {
      total,
      rows: sorted.map((row) => ({
        sessionId: row.sessionId,
        sourceId: row.sourceId,
        conflict: Number(row.conflict),
        updated:
          [
            typeof row.capturedUpdated === 'string' ? row.capturedUpdated : '',
            typeof row.sourceId === 'string' ? (updatedBySource.get(row.sourceId) ?? '') : '',
          ]
            .filter((value) => value)
            .map((value) => ({ value, time: Date.parse(value) }))
            .filter(({ time }) => Number.isFinite(time))
            .sort((a, b) => b.time - a.time)[0]?.value ?? '',
      })),
      hidden,
    };
  }

  capturedPiSessions(): string[] {
    return this.db
      .prepare(`SELECT DISTINCT session_id FROM records
      WHERE session_id IS NOT NULL`)
      .all()
      .map((row) => String(row.session_id));
  }

  /** One background batch; original Pi files and shared request objects remain untouched. */
  purgeCapturedPiHistory(limit = 256, sourceId?: string): number {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 4096)
      throw new Error('Invalid Pi history purge limit');
    return this.transaction(() => {
      const rows = this.db
        .prepare(`SELECT e.rowid AS row_id, e.source_id, b.body
        FROM pi_entries e
        LEFT JOIN pi_entry_bodies b ON b.source_id=e.source_id
          AND b.generation=e.generation AND b.id=e.id
        WHERE ${
          sourceId === undefined
            ? `e.source_id IN (
          SELECT s.id FROM pi_sources s WHERE s.status<>'cleaned' AND EXISTS
            (SELECT 1 FROM records r WHERE r.session_id=s.session_id))`
            : 'e.source_id=?'
        }
        LIMIT ?`)
        .all(...(sourceId === undefined ? [limit] : [sourceId, limit]));
      if (!rows.length) return 0;
      const sources = [...new Set(rows.map((row) => String(row.source_id)))];
      const ids = JSON.stringify(sources);
      this.db
        .prepare(`UPDATE pi_generations SET checkpoint=json_set(
        COALESCE(checkpoint,'{"hash":"request-only"}'),'$.requestOnly',json('true'),
        '$.sessionName',COALESCE((SELECT e.name FROM pi_entries e
          WHERE e.source_id=pi_generations.source_id AND e.generation=pi_generations.generation
            AND e.type='session_info' ORDER BY e.offset DESC LIMIT 1),
          json_extract(checkpoint,'$.sessionName')))
        WHERE source_id IN (SELECT value FROM json_each(?))
          AND COALESCE(json_extract(checkpoint,'$.requestOnly'),0)<>1`)
        .run(ids);
      this.db
        .prepare('DELETE FROM pi_entries WHERE rowid IN (SELECT value FROM json_each(?))')
        .run(JSON.stringify(rows.map((row) => Number(row.row_id))));
      this.db
        .prepare('DELETE FROM pi_costs WHERE source_id IN (SELECT value FROM json_each(?))')
        .run(ids);
      this.db
        .prepare('DELETE FROM pi_cost_views WHERE source_id IN (SELECT value FROM json_each(?))')
        .run(ids);
      for (const source of sources) this.cloneIdentities.delete(source);
      this.costBatches.clear();
      this.clearOverviewSnapshot();
      this.content.release(rows.flatMap((row) => (row.body == null ? [] : [Number(row.body)])));
      return rows.length;
    });
  }

  // 扫描只需要来源身份，避免读取和汇总全部历史消息。
  listPiSourceRefs() {
    return this.db
      .prepare(`SELECT id, session_id AS sessionId, path, root, identity, status,
      active_generation AS activeGeneration FROM pi_sources ORDER BY id`)
      .all();
  }

  /**
   * 会话详情页每两秒轮询一次：筛选、游标、冲突来源数和隐藏基线都由 SQLite 完成，
   * 不再把全库来源引用和全部隐藏记录搬到应用层过滤。页面再按返回的 ID 取整行。
   */
  piSourcePage(
    after: string | undefined,
    sessionId?: string,
  ): { rows: PiSourceRef[]; next: string | null } {
    const params: Record<string, string | number> = {};
    // 与旧实现一致：已清理的来源既不进结果，也不参与会话内来源计数。
    const where: string[] = ["s.status <> 'cleaned'"];
    // 单会话查询一次给出该会话的全部来源，忽略游标；游标只用于列表页。
    if (sessionId !== undefined) {
      where.push('s.session_id = :session');
      params.session = sessionId;
    } else if (after !== undefined && after !== '') {
      where.push('s.id > :after');
      params.after = after;
    }
    // 按会话查看时一次给出该会话的全部来源（与旧行为一致），列表页才受 20 行游标限制。
    const limit = sessionId === undefined ? 'LIMIT 20' : '';
    const rows = this.db
      .prepare(
        `SELECT s.id, s.session_id AS sessionId, s.status,
        (SELECT count(*) FROM pi_sources p
          WHERE p.session_id = s.session_id AND p.status <> 'cleaned') AS peers,
        h.session_id IS NOT NULL AS hiddenSession,
        h.baseline_offset IS NOT NULL AS hiddenBaselineEstablished
        FROM pi_sources s LEFT JOIN pi_hidden h ON h.session_id = s.session_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY s.id ${limit}`,
      )
      .all(params)
      .flatMap((row) => {
        const peers = Number(row.peers);
        const conflict = peers > 1;
        const ref: PiSourceRef = {
          id: String(row.id),
          sessionId: String(row.sessionId),
          conflict,
          hidden: !conflict && Boolean(row.hiddenSession),
          hiddenBaselineEstablished: Boolean(row.hiddenBaselineEstablished),
        };
        return String(row.status) === 'cleaned' ? [] : [ref];
      });
    const last = rows.at(-1);
    let next: string | null = null;
    // 按会话查看时不提供游标：一次给出该会话的全部来源，与旧行为一致。
    if (last && sessionId === undefined) {
      const more = this.db
        .prepare(`SELECT 1 AS more FROM pi_sources s WHERE s.id > :after
          AND s.status <> 'cleaned' LIMIT 1`)
        .get({ after: last.id });
      next = more ? last.id : null;
    }
    return { rows, next };
  }

  // 网页显示标题与用量：名字取最后一条 session_info，
  // 标题退回首条用户文本（与 pi 的会话名规则一致），用量只汇总 assistant 消息自带的 usage。
  // 传数组时一次查询返回多个来源，避免首页逐行调用造成 N+1。
  listPiSources(filter?: string | string[]): Array<Record<string, unknown>> {
    const ids = filter === undefined ? null : Array.isArray(filter) ? filter : [filter];
    const filterArg = ids === null ? null : JSON.stringify(ids);
    const cacheEligible = `e.role = 'assistant' AND
      typeof(e.input_tokens) IN ('integer', 'real') AND
      typeof(e.cache_read_tokens) IN ('integer', 'real') AND
      typeof(e.cache_write_tokens) IN ('integer', 'real') AND
      e.input_tokens >= 0 AND
      e.cache_read_tokens >= 0 AND
      e.cache_write_tokens >= 0`;
    // Resolve the unique parent once per source and join each matching entry once. Repeating
    // correlated parent/entry lookups inside every aggregate made clone-heavy lists expensive.
    const inherited = "e.role = 'assistant' AND pe.id IS NOT NULL";
    const sources = this.db
      .prepare(`SELECT s.id, s.session_id AS sessionId, s.path, s.root, s.identity, s.status,
      json_extract(g.checkpoint, '$.header.parentSession') AS parentPath,
      json_extract(g.checkpoint, '$.header.cwd') AS workspaceCwd,
      CASE WHEN json_extract(g.checkpoint, '$.header.parentSession') IS NOT NULL THEN p.id IS NOT NULL
      END AS parentAvailable,
      SUM(CASE WHEN ${inherited} THEN e.total_tokens END) AS inheritedTokens,
      SUM(CASE WHEN ${inherited} THEN 1 ELSE 0 END) AS inheritedReplies,
      SUM(CASE WHEN ${inherited} AND typeof(e.total_tokens) IN ('integer', 'real') THEN 1 ELSE 0 END) AS inheritedTokenReplies,
      SUM(CASE WHEN e.role = 'assistant' AND typeof(e.total_tokens) IN ('integer', 'real') THEN 1 ELSE 0 END) AS tokenReplies,
      s.active_generation AS activeGeneration, g.offset AS activeOffset,
      COALESCE(json_extract(g.checkpoint, '$.requestOnly'), 0) AS requestOnly,
      COALESCE((SELECT e.name FROM pi_entries e
        WHERE e.source_id = s.id AND e.generation = s.active_generation AND e.type = 'session_info'
        ORDER BY e.offset DESC LIMIT 1), json_extract(g.checkpoint, '$.sessionName')) AS sessionName,
      (SELECT e.first_text FROM pi_entries e
        WHERE e.source_id = s.id AND e.generation = s.active_generation AND e.type = 'message'
          AND e.role = 'user' AND e.first_text IS NOT NULL
        ORDER BY e.offset LIMIT 1) AS firstUser,
      (SELECT COALESCE(NULLIF(e.response_model, ''), NULLIF(e.model, ''))
        FROM pi_entries e
        WHERE e.source_id = s.id AND e.generation = s.active_generation
          AND e.role = 'assistant'
          AND ((typeof(e.response_model) = 'text' AND e.response_model <> '')
            OR (typeof(e.model) = 'text' AND e.model <> ''))
        ORDER BY e.offset DESC LIMIT 1) AS lastModel,
      MAX(CASE WHEN e.type = 'message' AND e.role = 'assistant'
        THEN e.timestamp END) AS updatedAt,
      SUM(CASE WHEN e.role = 'assistant' THEN e.input_tokens END) AS inputTokens,
      SUM(CASE WHEN e.role = 'assistant' THEN e.output_tokens END) AS outputTokens,
      SUM(CASE WHEN e.role = 'assistant' THEN e.cache_read_tokens END) AS cacheReadTokens,
      SUM(CASE WHEN e.role = 'assistant' THEN e.cache_write_tokens END) AS cacheWriteTokens,
      SUM(CASE WHEN e.role = 'assistant' THEN e.total_tokens END) AS totalTokens,
      SUM(CASE WHEN ${cacheEligible} THEN
        e.input_tokens + e.cache_read_tokens + e.cache_write_tokens END) AS cachePairedInputTokens,
      SUM(CASE WHEN ${cacheEligible} THEN e.cache_read_tokens END) AS cachePairedReadTokens,
      SUM(CASE WHEN e.role = 'assistant' THEN 1 ELSE 0 END) AS replies
      FROM pi_sources s LEFT JOIN pi_generations g ON g.source_id = s.id AND g.generation = s.active_generation
      LEFT JOIN pi_sources p ON p.path = json_extract(g.checkpoint, '$.header.parentSession')
        AND p.status <> 'cleaned' AND p.id <> s.id
        AND (SELECT COUNT(*) FROM pi_sources q WHERE q.path = p.path AND q.status <> 'cleaned') = 1
      LEFT JOIN pi_entries e
        ON e.source_id = s.id AND e.generation = s.active_generation
      LEFT JOIN pi_entries pe ON pe.source_id = p.id AND pe.generation = p.active_generation
        AND pe.id = e.id AND pe.hash = e.hash
      ${ids === null ? '' : 'WHERE s.id IN (SELECT value FROM json_each(?))'}
      GROUP BY s.id ORDER BY s.id`)
      .all(...(ids === null ? [] : [filterArg]))
      .map(
        ({ workspaceCwd, ...source }): Record<string, unknown> => ({
          ...source,
          cwd: typeof workspaceCwd === 'string' && workspaceCwd.trim() ? workspaceCwd.trim() : null,
          temporaryWorkspace: Number(isTemporaryWorkspace(workspaceCwd)),
        }),
      );
    const refs =
      ids === null
        ? sources
        : this.db
            .prepare(`SELECT s.id, s.session_id AS sessionId,
      s.path, s.status, s.active_generation AS activeGeneration, g.offset AS activeOffset
      FROM pi_sources s LEFT JOIN pi_generations g
      ON g.source_id = s.id AND g.generation = s.active_generation`)
            .all();
    const captures = this.list(
      ids === null ? undefined : sources.map((source) => String(source.sessionId)),
    );
    const parentEntries = new Map<string, Set<string>>();
    const readCache = this.db.prepare(
      'SELECT fingerprint, summary FROM session_cost_totals WHERE scope = ?',
    );
    const writeCache = this.deferCostWrites
      ? undefined
      : this.db.prepare(`INSERT INTO session_cost_totals (scope,fingerprint,summary) VALUES (?,?,?)
      ON CONFLICT(scope) DO UPDATE SET fingerprint=excluded.fingerprint,summary=excluded.summary`);
    const saveCache = (scope: string, fingerprint: string, value: unknown, previous: unknown) => {
      const summary = JSON.stringify(value);
      if (writeCache) writeCache.run(scope, fingerprint, summary);
      else
        this.piHistoryBackfill?.totals.push({
          scope,
          fingerprint,
          summary,
          previous: typeof previous === 'string' ? previous : null,
        });
    };
    return sources.map((source) => {
      if (source.activeOffset === null || source.status === 'cleaned') return source;
      const uniqueSession =
        refs.filter(
          (candidate) => candidate.sessionId === source.sessionId && candidate.status !== 'cleaned',
        ).length === 1;
      const actual = (
        uniqueSession ? captures.filter((record) => record.sessionId === source.sessionId) : []
      ).map((record) => ({
        ...record.summary,
        branchId: record.branchId,
        createdAt: record.createdAt,
      }));
      const sessionFingerprint = createHash('sha256')
        .update(
          JSON.stringify([
            costCacheVersion,
            source.id,
            source.activeGeneration,
            source.activeOffset,
            actual,
          ]),
        )
        .digest('hex');
      const sessionKey = `row:source:${source.id}`;
      const cachedSession = readCache.get(sessionKey);
      const sessionCosts =
        cachedSession?.fingerprint === sessionFingerprint
          ? JSON.parse(String(cachedSession.summary))
          : sumSessionCosts(this.listPiCostRecords(String(source.id)), actual);
      if (cachedSession?.fingerprint !== sessionFingerprint)
        saveCache(sessionKey, sessionFingerprint, sessionCosts, cachedSession?.fingerprint);
      const withCosts = { ...source, sessionCosts };
      if (source.parentAvailable !== 1) return withCosts;
      const parent = refs.find(
        (candidate) => candidate.path === source.parentPath && candidate.status !== 'cleaned',
      );
      if (!parent) return withCosts;
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify([
            costCacheVersion,
            source.id,
            source.activeGeneration,
            source.activeOffset,
            parent.id,
            parent.activeGeneration,
            parent.activeOffset,
            actual,
          ]),
        )
        .digest('hex');
      const cacheKey = `clone:source:${source.id}`;
      const cached = readCache.get(cacheKey);
      if (cached?.fingerprint === fingerprint)
        return { ...withCosts, cloneCosts: JSON.parse(String(cached.summary)) };
      let original = parentEntries.get(String(parent.id));
      if (!original) {
        original = new Set(
          this.listPiCostEntries(String(parent.id)).map((entry) =>
            JSON.stringify([entry.id, entry.contentHash]),
          ),
        );
        parentEntries.set(String(parent.id), original);
      }
      const records = reconcileSessionRecords(this.listPiCostRecords(String(source.id)), actual);
      const inherited: typeof records = [],
        current: typeof records = [];
      for (const record of records) {
        const identity = record as Record<string, unknown>;
        (original.has(JSON.stringify([identity.id, identity.contentHash]))
          ? inherited
          : current
        ).push(record);
      }
      const cloneCosts = {
        inherited: sumSessionCosts(inherited, []),
        current: sumSessionCosts(current, []),
      };
      saveCache(cacheKey, fingerprint, cloneCosts, cached?.fingerprint);
      return { ...withCosts, cloneCosts };
    });
  }

  /** One lightweight source row, so a detail request does not need a full source scan. */
  getPiSourceRef(sourceId: string) {
    return this.db
      .prepare(`SELECT id, session_id AS sessionId, path, root, identity, status,
      active_generation AS activeGeneration FROM pi_sources WHERE id = ?`)
      .get(sourceId);
  }

  beginPiGeneration(sourceId: string): number {
    return this.transaction(() => {
      if (
        !this.db
          .prepare("SELECT id FROM pi_sources WHERE id = ? AND status <> 'cleaned'")
          .get(sourceId)
      )
        throw new Error('Unknown pi source');
      const row = this.db
        .prepare(
          'SELECT COALESCE(MAX(generation), -1) + 1 AS generation FROM pi_generations WHERE source_id = ?',
        )
        .get(sourceId);
      const generation = Number(row?.generation);
      this.db
        .prepare('INSERT INTO pi_generations (source_id, generation) VALUES (?, ?)')
        .run(sourceId, generation);
      return generation;
    });
  }

  getPiProgress(sourceId: string, generation: number) {
    const row = this.db
      .prepare('SELECT offset FROM pi_generations WHERE source_id = ? AND generation = ?')
      .get(sourceId, generation);
    return row ? Number(row.offset) : undefined;
  }

  getPiCheckpoint(sourceId: string, generation: number): PiCheckpoint | undefined {
    const row = this.db
      .prepare('SELECT checkpoint FROM pi_generations WHERE source_id = ? AND generation = ?')
      .get(sourceId, generation);
    return row?.checkpoint == null
      ? undefined
      : (JSON.parse(String(row.checkpoint)) as PiCheckpoint);
  }

  listPiGenerations(sourceId: string): PiGeneration[] {
    return this.db
      .prepare(`SELECT g.generation, g.offset, g.checkpoint,
      g.generation = s.active_generation AS active FROM pi_generations g
      JOIN pi_sources s ON s.id = g.source_id WHERE g.source_id = ? ORDER BY g.generation`)
      .all(sourceId)
      .map((row) => ({
        generation: Number(row.generation),
        offset: Number(row.offset),
        checkpoint:
          row.checkpoint === null ? null : (JSON.parse(String(row.checkpoint)) as PiCheckpoint),
        active: Boolean(row.active),
      }));
  }

  savePiVerifiedFile(
    sourceId: string,
    generation: number,
    hash: string,
    verifiedFile: unknown,
  ): void {
    this.db
      .prepare(`UPDATE pi_generations SET checkpoint = json_set(checkpoint, '$.verifiedFile', json(?))
      WHERE source_id = ? AND generation = ? AND json_extract(checkpoint, '$.hash') = ?
        AND generation = (SELECT active_generation FROM pi_sources WHERE id = ? AND status = 'available')`)
      .run(JSON.stringify(verifiedFile), sourceId, generation, hash, sourceId);
  }

  commitPiBatch(batch: PiBatch): void {
    this.transaction(() => {
      if (
        !Number.isSafeInteger(batch.expectedOffset) ||
        !Number.isSafeInteger(batch.offset) ||
        batch.expectedOffset < 0 ||
        batch.offset < batch.expectedOffset
      )
        throw new Error('Invalid pi progress');
      if (this.getPiProgress(batch.sourceId, batch.generation) !== batch.expectedOffset)
        throw new Error('Pi progress mismatch');
      const insert = this.db.prepare(
        `INSERT INTO pi_entries (source_id, generation, id, parent_id, type, timestamp, offset, hash,
          role, model, response_model, response_id, name, first_text, preview, input_tokens,
          output_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
          has_cache_write_1h, total_tokens, text_fields, provider)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertBody = this.db.prepare(
        'INSERT INTO pi_entry_bodies (source_id, generation, id, body) VALUES (?, ?, ?, ?)',
      );
      const insertCost = this.db.prepare(
        'INSERT OR IGNORE INTO pi_costs (source_id, entry_id, content_hash, snapshot) VALUES (?, ?, ?, ?)',
      );
      let previous = batch.expectedOffset - 1;
      const requestOnly =
        batch.preferRequests === true &&
        Boolean(
          this.db
            .prepare(
              `SELECT 1 FROM pi_sources s JOIN records r ON r.session_id=s.session_id
         WHERE s.id=? LIMIT 1`,
            )
            .get(batch.sourceId),
        );
      for (const entry of requestOnly ? [] : batch.entries) {
        if (
          !Number.isSafeInteger(entry.offset) ||
          entry.offset < batch.expectedOffset ||
          entry.offset <= previous ||
          entry.offset >= batch.offset
        )
          throw new Error('Invalid pi entry offset');
        const text = JSON.stringify(entry.raw);
        if (text === undefined) throw new TypeError('Pi entry must be JSON serializable');
        const hash = jsonHash(text);
        const fields = projectPiEntry(entry.raw);
        insert.run(
          batch.sourceId,
          batch.generation,
          entry.id,
          entry.parentId,
          entry.type,
          entry.timestamp,
          entry.offset,
          hash,
          fields.role,
          fields.model,
          fields.responseModel,
          fields.responseId,
          fields.name,
          fields.firstText,
          fields.preview,
          fields.input,
          fields.output,
          fields.cacheRead,
          fields.cacheWrite,
          fields.cacheWrite1h,
          fields.hasCacheWrite1h,
          fields.totalTokens,
          fields.textFields,
          fields.provider,
        );
        insertBody.run(batch.sourceId, batch.generation, entry.id, this.content.put(text));
        if (
          entry.type === 'message' &&
          entry.timestamp &&
          entry.raw &&
          typeof entry.raw === 'object'
        ) {
          const message = (entry.raw as Record<string, unknown>).message;
          const cost = snapshotPiReply(message, entry.timestamp);
          if (cost) insertCost.run(batch.sourceId, entry.id, hash, JSON.stringify(cost));
        }
        previous = entry.offset;
      }
      if (
        batch.checkpoint !== undefined &&
        (typeof batch.checkpoint.hash !== 'string' || !batch.checkpoint.hash)
      )
        throw new Error('Invalid pi checkpoint');
      if (
        batch.checkpoint?.segmentFingerprint !== undefined &&
        (!batch.checkpoint.segments ||
          segmentFingerprint(batch.checkpoint.segments, batch.offset) !==
            batch.checkpoint.segmentFingerprint)
      )
        throw new Error('Invalid pi segment fingerprint');
      // Keep the append marker across batches so a restart still knows the base prefix.
      const saved = this.db
        .prepare('SELECT checkpoint FROM pi_generations WHERE source_id = ? AND generation = ?')
        .get(batch.sourceId, batch.generation);
      const savedCheckpoint = saved?.checkpoint
        ? (JSON.parse(String(saved.checkpoint)) as PiCheckpoint)
        : undefined;
      const marker = savedCheckpoint?.staged;
      const checkpoint =
        batch.checkpoint === undefined
          ? undefined
          : {
              ...batch.checkpoint,
              ...(marker && !batch.checkpoint.staged ? { staged: marker } : {}),
              ...(requestOnly || savedCheckpoint?.requestOnly ? { requestOnly: true } : {}),
            };
      this.db
        .prepare(
          'UPDATE pi_generations SET offset = ?, checkpoint = ? WHERE source_id = ? AND generation = ?',
        )
        .run(
          batch.offset,
          checkpoint === undefined ? null : JSON.stringify(checkpoint),
          batch.sourceId,
          batch.generation,
        );
    });
  }

  /** Copy a bounded prefix batch inside SQLite without materializing entry bodies in JS. */
  copyPiGenerationBatch(
    sourceId: string,
    fromGeneration: number,
    generation: number,
    expectedOffset: number,
    limit: number,
    checkpoint: PiCheckpoint,
  ): number {
    if (!Number.isSafeInteger(limit) || limit < 1 || !checkpoint?.hash)
      throw new Error('Invalid pi copy limit or checkpoint');
    return this.transaction(() => {
      const source = this.db
        .prepare("SELECT active_generation FROM pi_sources WHERE id = ? AND status <> 'cleaned'")
        .get(sourceId);
      if (
        !source ||
        Number(source.active_generation) !== fromGeneration ||
        generation === fromGeneration
      )
        throw new Error('Invalid pi copy generation');
      const end = this.getPiProgress(sourceId, fromGeneration);
      if (
        !Number.isSafeInteger(expectedOffset) ||
        expectedOffset < 0 ||
        end === undefined ||
        expectedOffset > end ||
        this.getPiProgress(sourceId, generation) !== expectedOffset
      )
        throw new Error('Pi progress mismatch');
      const rows = this.db
        .prepare(
          'SELECT offset FROM pi_entries WHERE source_id = ? AND generation = ? AND offset >= ? ORDER BY offset LIMIT ?',
        )
        .all(sourceId, fromGeneration, expectedOffset, limit + 1);
      let count = Math.min(limit, rows.length);
      while (
        count > 1 &&
        count < rows.length &&
        Number(rows[count]?.offset) - expectedOffset > 1024 * 1024
      )
        count--;
      const offset = Number(rows[count]?.offset ?? end);
      this.db
        .prepare(`INSERT INTO pi_entries (source_id, generation, id, parent_id, type, timestamp, offset, hash,
          role, model, response_model, response_id, name, first_text, preview, input_tokens,
          output_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
          has_cache_write_1h, total_tokens, text_fields, provider)
        SELECT source_id, ?, id, parent_id, type, timestamp, offset, hash,
          role, model, response_model, response_id, name, first_text, preview, input_tokens,
          output_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
          has_cache_write_1h, total_tokens, text_fields, provider FROM pi_entries
        WHERE source_id = ? AND generation = ? AND offset >= ? AND offset < ?`)
        .run(generation, sourceId, fromGeneration, expectedOffset, offset);
      // 正文表没有 offset，按条目表的 offset 范围挑同一批正文。
      this.db
        .prepare(`INSERT INTO pi_entry_bodies (source_id, generation, id, body)
        SELECT b.source_id, ?, b.id, b.body FROM pi_entry_bodies b
        JOIN pi_entries e ON e.source_id = b.source_id AND e.generation = b.generation AND e.id = b.id
        WHERE b.source_id = ? AND b.generation = ? AND e.offset >= ? AND e.offset < ?`)
        .run(generation, sourceId, fromGeneration, expectedOffset, offset);
      this.db
        .prepare(
          'UPDATE pi_generations SET offset = ?, checkpoint = ? WHERE source_id = ? AND generation = ?',
        )
        .run(offset, JSON.stringify(checkpoint), sourceId, generation);
      return offset;
    });
  }

  /** Create a staging generation that only appends to an existing active prefix. */
  stagePiAppend(
    sourceId: string,
    baseGeneration: number,
    baseOffset: number,
    baseHash: string,
  ): number {
    if (!Number.isSafeInteger(baseOffset) || baseOffset <= 0 || !baseHash)
      throw new Error('Invalid pi append base');
    return this.transaction(() => {
      const source = this.db
        .prepare("SELECT active_generation FROM pi_sources WHERE id = ? AND status <> 'cleaned'")
        .get(sourceId);
      if (!source || Number(source.active_generation) !== baseGeneration)
        throw new Error('Pi append base changed');
      const base = this.db
        .prepare(
          'SELECT offset, checkpoint FROM pi_generations WHERE source_id = ? AND generation = ?',
        )
        .get(sourceId, baseGeneration);
      const baseCheckpoint = base?.checkpoint
        ? (JSON.parse(String(base.checkpoint)) as PiCheckpoint)
        : undefined;
      if (!base || Number(base.offset) !== baseOffset || baseCheckpoint?.hash !== baseHash)
        throw new Error('Pi append base changed');
      const row = this.db
        .prepare(
          'SELECT COALESCE(MAX(generation), -1) + 1 AS generation FROM pi_generations WHERE source_id = ?',
        )
        .get(sourceId);
      const generation = Number(row?.generation);
      this.db
        .prepare(
          'INSERT INTO pi_generations (source_id, generation, offset, checkpoint) VALUES (?, ?, ?, ?)',
        )
        .run(
          sourceId,
          generation,
          baseOffset,
          JSON.stringify({
            hash: baseHash,
            ...(baseCheckpoint?.header ? { header: baseCheckpoint.header } : {}),
            staged: { generation: baseGeneration, offset: baseOffset, hash: baseHash },
          }),
        );
      return generation;
    });
  }

  /**
   * Atomically move a staged suffix into its base generation. Everything happens in one
   * transaction, so a crash or a failed guard leaves the active generation byte-for-byte
   * unchanged and the staged rows unreachable.
   */
  mergePiGeneration(merge: PiMerge): void {
    const { sourceId, generation, baseGeneration, baseOffset, baseHash } = merge;
    if (generation === baseGeneration || !baseHash) throw new Error('Invalid pi merge generation');
    this.transaction(() => {
      const source = this.db
        .prepare("SELECT active_generation FROM pi_sources WHERE id = ? AND status <> 'cleaned'")
        .get(sourceId);
      if (!source || Number(source.active_generation) !== baseGeneration)
        throw new Error('Pi merge base changed');
      const rows = this.db
        .prepare(
          'SELECT generation, offset, checkpoint FROM pi_generations WHERE source_id = ? AND generation IN (?, ?)',
        )
        .all(sourceId, baseGeneration, generation);
      const base = rows.find((row) => Number(row.generation) === baseGeneration);
      const staged = rows.find((row) => Number(row.generation) === generation);
      if (!base || !staged) throw new Error('Pi merge generation is gone');
      const baseCheckpoint = base.checkpoint
        ? (JSON.parse(String(base.checkpoint)) as PiCheckpoint)
        : undefined;
      const stagedCheckpoint = staged.checkpoint
        ? (JSON.parse(String(staged.checkpoint)) as PiCheckpoint)
        : undefined;
      const marker = stagedCheckpoint?.staged;
      if (
        Number(base.offset) !== baseOffset ||
        baseCheckpoint?.hash !== baseHash ||
        !marker ||
        marker.generation !== baseGeneration ||
        marker.offset !== baseOffset ||
        marker.hash !== baseHash ||
        Number(staged.offset) < baseOffset
      )
        throw new Error('Pi merge base changed');
      // The resumed parser cannot see prefix IDs, so the merge itself rejects a reused id.
      if (
        this.db
          .prepare(`SELECT 1 FROM pi_entries WHERE source_id = ? AND generation = ? AND id IN
            (SELECT id FROM pi_entries WHERE source_id = ? AND generation = ?) LIMIT 1`)
          .get(sourceId, baseGeneration, sourceId, generation)
      )
        throw new Error('Duplicate pi entry id');
      this.db
        .prepare('UPDATE pi_entries SET generation = ? WHERE source_id = ? AND generation = ?')
        .run(baseGeneration, sourceId, generation);
      const { staged: _staged, ...next } = stagedCheckpoint ?? { hash: baseHash };
      this.db
        .prepare(
          'UPDATE pi_generations SET offset = ?, checkpoint = ? WHERE source_id = ? AND generation = ?',
        )
        .run(Number(staged.offset), JSON.stringify(next), sourceId, baseGeneration);
      this.db
        .prepare('DELETE FROM pi_generations WHERE source_id = ? AND generation = ?')
        .run(sourceId, generation);
    });
  }

  activatePiGeneration(
    sourceId: string,
    generation: number,
    proof?: {
      sessionId: string;
      baselineGeneration: number;
      identity: string;
      offset: number;
      hash: string;
      requestIds?: readonly string[];
    },
  ): void {
    this.transaction(() => {
      if (this.getPiProgress(sourceId, generation) === undefined)
        throw new Error('Unknown pi generation');
      this.db
        .prepare('UPDATE pi_sources SET active_generation = ? WHERE id = ?')
        .run(generation, sourceId);
      if (proof) {
        this.db
          .prepare(`DELETE FROM pi_hidden WHERE session_id = ? AND source_id = ?
          AND generation = ? AND baseline_identity = ? AND baseline_offset = ? AND baseline_hash = ?
          AND EXISTS (SELECT 1 FROM pi_sources WHERE id = ? AND session_id = ? AND identity = ? AND active_generation = ? AND status = 'available')
          AND (SELECT COUNT(*) FROM pi_sources WHERE session_id = pi_hidden.session_id) = 1
          AND (EXISTS (SELECT 1 FROM pi_entries WHERE source_id = ? AND generation = ? AND offset >= ?
            AND type IN ('message', 'custom_message', 'branch_summary', 'compaction', 'context_edit'))
            OR EXISTS (SELECT 1 FROM records WHERE id IN (SELECT value FROM json_each(?))
              AND session_id = ? AND json_extract(summary,'$.source')='pi-history'
              AND json_extract(summary,'$.piHistory.sourceId') = ?))`)
          .run(
            proof.sessionId,
            sourceId,
            proof.baselineGeneration,
            proof.identity,
            proof.offset,
            proof.hash,
            sourceId,
            proof.sessionId,
            proof.identity,
            generation,
            sourceId,
            generation,
            proof.offset,
            JSON.stringify(proof.requestIds ?? []),
            proof.sessionId,
            sourceId,
          );
      }
    });
  }

  /** Retain frozen costs for equal entries in every surviving generation. */
  private releasePiGenerationCosts(sourceId: string, generation: number, rowIds?: string): void {
    const batch = rowIds === undefined ? '' : 'AND rowid IN (SELECT value FROM json_each(?))';
    this.db
      .prepare(`DELETE FROM pi_costs AS c WHERE c.source_id = ?
        AND (c.entry_id, c.content_hash) IN (
          SELECT id, hash FROM pi_entries WHERE source_id = ? AND generation = ? ${batch}
        )
        AND NOT EXISTS (
          SELECT 1 FROM pi_entries e WHERE e.source_id = c.source_id AND e.id = c.entry_id
            AND e.hash = c.content_hash AND e.generation <> ?
        )`)
      .run(sourceId, sourceId, generation, ...(rowIds === undefined ? [] : [rowIds]), generation);
  }

  /** Remove one bounded batch from an obsolete generation after a successful activation. */
  prunePiGenerations(sourceId: string, limit: number): boolean {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid pi prune limit');
    return this.transaction(() => {
      const obsolete = this.db
        .prepare(`SELECT g.generation FROM pi_generations g
          JOIN pi_sources s ON s.id = g.source_id
          WHERE g.source_id = ? AND g.generation <> s.active_generation
            AND NOT EXISTS (SELECT 1 FROM pi_hidden h WHERE h.source_id = g.source_id AND h.generation = g.generation)
          ORDER BY g.generation LIMIT 1`)
        .get(sourceId);
      if (!obsolete) return false;
      const generation = Number(obsolete.generation);
      // A crash during pruning must not make this incomplete generation resumable.
      this.db
        .prepare(
          'UPDATE pi_generations SET checkpoint = NULL WHERE source_id = ? AND generation = ?',
        )
        .run(sourceId, generation);
      const bodyIds = this.db
        .prepare(`SELECT e.rowid AS row_id, b.body FROM pi_entries e LEFT JOIN pi_entry_bodies b
        ON e.source_id=b.source_id AND e.generation=b.generation AND e.id=b.id
        WHERE e.source_id=? AND e.generation=? LIMIT ?`)
        .all(sourceId, generation, limit);
      const rowIds = JSON.stringify(bodyIds.map((row) => Number(row.row_id)));
      this.releasePiGenerationCosts(sourceId, generation, rowIds);
      this.db
        .prepare('DELETE FROM pi_entries WHERE rowid IN (SELECT value FROM json_each(?))')
        .run(rowIds);
      this.content.release(bodyIds.flatMap((row) => (row.body == null ? [] : [Number(row.body)])));
      this.db
        .prepare(`DELETE FROM pi_generations WHERE source_id = ? AND generation = ?
          AND NOT EXISTS (SELECT 1 FROM pi_entries WHERE source_id = ? AND generation = ?)`)
        .run(sourceId, generation, sourceId, generation);
      return true;
    });
  }

  discardPiGeneration(sourceId: string, generation: number): void {
    this.transaction(() => {
      const source = this.db
        .prepare('SELECT active_generation FROM pi_sources WHERE id = ?')
        .get(sourceId);
      if (!source || Number(source.active_generation) === generation)
        throw new Error('Cannot discard active pi generation');
      const bodyIds = this.db
        .prepare('SELECT body FROM pi_entry_bodies WHERE source_id=? AND generation=?')
        .all(sourceId, generation);
      this.releasePiGenerationCosts(sourceId, generation);
      this.db
        .prepare('DELETE FROM pi_generations WHERE source_id = ? AND generation = ?')
        .run(sourceId, generation);
      this.content.release(bodyIds.flatMap((row) => (row.body == null ? [] : [Number(row.body)])));
    });
  }

  /**
   * 当前 generation、条目数与最后一个 offset。思考缓存的键用它：只追加时 offset 不变而条目数变，
   * 等长改写时三者可能全部不变，但 generation 会换。
   */
  piHistoryRevision(sourceId: string): string {
    const row = this.db
      .prepare(`SELECT COUNT(e.id) AS count, MAX(e.offset) AS offset,
        s.active_generation AS generation,
        COALESCE(json_extract(g.checkpoint, '$.requestOnly'), 0) AS request_only
      FROM pi_sources s
      LEFT JOIN pi_generations g ON g.source_id=s.id AND g.generation=s.active_generation
      LEFT JOIN pi_entries e ON e.source_id=s.id AND e.generation=s.active_generation
      WHERE s.id = ? GROUP BY s.id`)
      .get(sourceId);
    return `${String(row?.generation ?? '')}:${Number(row?.count ?? 0)}:${row?.offset == null ? '' : String(row.offset)}:${Number(row?.request_only ?? 0)}`;
  }

  listPiEntryPreview(sourceId: string) {
    return this.db
      .prepare(`SELECT e.id, e.type, e.timestamp, e.preview AS text
      FROM pi_entries e JOIN pi_sources s ON s.id=e.source_id AND s.active_generation=e.generation
      WHERE e.source_id = ? ORDER BY e.offset DESC LIMIT 5`)
      .all(sourceId)
      .reverse();
  }

  /**
   * Entries of the active generation as the cost and clone-identity queries need them: light
   * columns plus the `pi_costs` snapshot for the same content hash. Compressed bodies are never
   * opened, so a damaged body cannot break cost reporting or clone identity.
   */
  private listPiCostEntries(sourceId: string, after = -1, limit = -1): PiCostEntry[] {
    const providerColumn = this.hasPiProvider ? 'e.provider' : 'NULL';
    const rows = this.db
      .prepare(`SELECT e.id, e.parent_id AS parentId, e.type, e.timestamp, e.offset, e.hash,
      s.active_generation AS generation, ${providerColumn} AS provider,
      e.role, e.model, e.response_model AS responseModel, e.response_id AS responseId,
      e.input_tokens AS input, e.output_tokens AS output, e.cache_read_tokens AS cacheRead,
      e.cache_write_tokens AS cacheWrite, e.cache_write_1h_tokens AS cacheWrite1h,
      e.has_cache_write_1h AS hasCacheWrite1h, e.text_fields AS textFields, c.snapshot AS cost
      FROM pi_entries e JOIN pi_sources s ON s.id=e.source_id AND s.active_generation=e.generation
      LEFT JOIN pi_costs c ON c.source_id=e.source_id AND c.entry_id=e.id AND c.content_hash=e.hash
      WHERE e.source_id = ? AND e.offset > ? ORDER BY e.offset LIMIT ?`)
      .all(sourceId, after, limit);
    const saveCost = this.piCostWriter(sourceId);
    const bodyOf = this.db.prepare(
      'SELECT body FROM pi_entry_bodies WHERE source_id = ? AND generation = ? AND id = ?',
    );
    const updateProvider =
      this.hasPiProvider && !this.deferCostWrites
        ? this.db.prepare(
            'UPDATE pi_entries SET provider = ? WHERE source_id = ? AND generation = ? AND id = ? AND provider IS NULL',
          )
        : undefined;
    const mapRows = () =>
      rows.map((row) => {
        const contentHash = String(row.hash);
        const timestamp = row.timestamp as string | null;
        const message = projectedPiMessage({
          role: row.role,
          model: row.model,
          responseModel: row.responseModel,
          responseId: row.responseId,
          textFields: row.textFields,
          input: row.input,
          output: row.output,
          cacheRead: row.cacheRead,
          cacheWrite: row.cacheWrite,
          cacheWrite1h: row.cacheWrite1h,
          hasCacheWrite1h: row.hasCacheWrite1h,
        });
        let provider = typeof row.provider === 'string' ? row.provider : undefined;
        if (
          provider === undefined &&
          (row.type === 'model_change' || (row.type === 'message' && message.role === 'assistant'))
        ) {
          const generation = Number(row.generation);
          const id = String(row.id);
          try {
            const body = bodyOf.get(sourceId, generation, id);
            if (body && body.body != null) {
              provider = extractPiEntryProvider(JSON.parse(this.content.read(Number(body.body))));
              if (updateProvider) updateProvider.run(provider, sourceId, generation, id);
              else if (this.hasPiProvider && this.piHistoryBackfill) {
                this.piHistoryBackfill.providers ??= [];
                this.piHistoryBackfill.providers.push({ sourceId, generation, id, provider });
              }
            }
          } catch {
            // A damaged or missing body must never break cost reporting; fall back to model catalog.
          }
        }
        let cost: CostSnapshot | null =
          row.cost == null ? null : (JSON.parse(String(row.cost)) as CostSnapshot);
        if (!cost && row.type === 'message' && timestamp) {
          cost = snapshotPiReply(message, timestamp);
          if (cost) saveCost(String(row.id), contentHash, cost);
        }
        return {
          id: String(row.id),
          parentId: row.parentId as string | null,
          type: String(row.type),
          timestamp,
          offset: Number(row.offset),
          contentHash,
          raw: { message },
          ...(provider ? { provider } : {}),
          ...(cost ? { cost } : {}),
        };
      });
    return this.deferCostWrites ? mapRows() : this.transaction(mapRows);
  }

  /** Full entries of the active generation, decoding each compressed body once. */
  listPiEntries(sourceId: string, after = -1, limit = -1): PiEntryRow[] {
    const readEntries = () => {
      const rows = this.db
        .prepare(`SELECT e.id, e.parent_id AS parentId, e.type, e.timestamp, e.offset, e.hash, b.body
      FROM pi_entries e JOIN pi_sources s ON s.id=e.source_id AND s.active_generation=e.generation
      LEFT JOIN pi_entry_bodies b ON b.source_id=e.source_id AND b.generation=e.generation AND b.id=e.id
      WHERE e.source_id = ? AND e.offset > ? ORDER BY e.offset LIMIT ?`)
        .all(sourceId, after, limit);
      const getCost = this.db.prepare(
        'SELECT snapshot FROM pi_costs WHERE source_id = ? AND entry_id = ? AND content_hash = ?',
      );
      const backfill: { id: string; hash: string; snapshot: CostSnapshot }[] = [];
      const entries = rows.map((row) => {
        // 缺正文的条目不能静默跳过，否则残缺的历史会被当成完整历史展示。
        if (row.body == null) throw new PiEntryBodyMissingError(String(row.id));
        const raw = JSON.parse(this.content.read(Number(row.body))) as unknown;
        const hash = String(row.hash);
        let cost: CostSnapshot | null = null;
        if (row.type === 'message' && row.timestamp && raw && typeof raw === 'object') {
          const saved = getCost.get(sourceId, row.id as string, hash);
          if (saved) {
            cost = JSON.parse(String(saved.snapshot)) as CostSnapshot;
          } else {
            cost = snapshotPiReply((raw as Record<string, unknown>).message, String(row.timestamp));
            if (cost) backfill.push({ id: String(row.id), hash, snapshot: cost });
          }
        }
        return {
          id: String(row.id),
          parentId: row.parentId as string | null,
          type: String(row.type),
          timestamp: row.timestamp as string | null,
          offset: Number(row.offset),
          raw,
          ...(cost ? { cost } : {}),
        };
      });
      return { entries, backfill };
    };
    const { entries, backfill } = this.piHistoryBackfill
      ? readEntries()
      : this.readTransaction(readEntries);
    if (backfill.length) {
      const costs = backfill.map((item) => ({ ...item, sourceId }));
      if (this.readOnly) this.piHistoryBackfill?.costs.push(...costs);
      else this.transaction(() => this.commitPiCostBackfill(costs));
    }
    return entries;
  }

  /**
   * One page of full entries bounded by row count and inflated UTF-8 size. Bodies are fetched one
   * key at a time, so neither the candidate scan nor an early stop materializes every BLOB; the
   * revision is read inside the same snapshot, so an append or generation switch during a paged
   * read is reported instead of splicing two versions together.
   */
  listPiEntriesBatch(
    sourceId: string,
    after = -1,
    maxRows = 32,
    maxBytes = 1024 * 1024,
    expectedRevision?: string,
  ): PiEntryBatch {
    if (!Number.isSafeInteger(maxRows) || maxRows < 1)
      throw new Error('Invalid pi batch row limit');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
      throw new Error('Invalid pi batch byte budget');
    const bodyOf = this.db.prepare(
      'SELECT body FROM pi_entry_bodies WHERE source_id = ? AND generation = ? AND id = ?',
    );
    const getCost = this.db.prepare(
      'SELECT snapshot FROM pi_costs WHERE source_id = ? AND entry_id = ? AND content_hash = ?',
    );
    const readPage = () => {
      const revision = this.piHistoryRevision(sourceId);
      if (expectedRevision !== undefined && expectedRevision !== revision)
        throw new PiRevisionMismatchError(expectedRevision, revision);
      // 多取一行只用于判断后面还有没有条目，不读正文。
      const candidates = this.db
        .prepare(`SELECT e.id, e.parent_id AS parentId, e.type, e.timestamp, e.offset, e.hash,
          e.generation FROM pi_entries e
          JOIN pi_sources s ON s.id = e.source_id AND s.active_generation = e.generation
          WHERE e.source_id = ? AND e.offset > ? ORDER BY e.offset LIMIT ?`)
        .all(sourceId, after, maxRows + 1);
      const rows: PiEntryRow[] = [];
      const backfill: { id: string; hash: string; snapshot: CostSnapshot }[] = [];
      let bytes = 0;
      let lastExamined = after;
      let stopped = false;
      for (const candidate of candidates.slice(0, maxRows)) {
        lastExamined = Number(candidate.offset);
        // 正文逐条按键读取：提前停止时后面的 BLOB 没有被取进内存。这里仍在同一读快照里，
        // 所以条目与正文不会因为并发追加、代切换或裁剪而对不上。
        const body = bodyOf.get(sourceId, Number(candidate.generation), String(candidate.id));
        // 缺正文不能跳过：跳过会让这一页变成一段被悄悄缩短的历史。
        if (!body) throw new PiEntryBodyMissingError(String(candidate.id));
        const text = this.content.read(Number(body.body));
        const size = Buffer.byteLength(text, 'utf8');
        // 单条正文超过预算也必须返回，否则游标永远无法前进。
        if (rows.length > 0 && bytes + size > maxBytes) {
          stopped = true;
          break;
        }
        const raw = JSON.parse(text) as unknown;
        const hash = String(candidate.hash);
        let cost: CostSnapshot | null = null;
        if (candidate.type === 'message' && candidate.timestamp && raw && typeof raw === 'object') {
          const saved = getCost.get(sourceId, String(candidate.id), hash);
          if (saved) {
            cost = JSON.parse(String(saved.snapshot)) as CostSnapshot;
          } else {
            cost = snapshotPiReply(
              (raw as Record<string, unknown>).message,
              String(candidate.timestamp),
            );
            if (cost) backfill.push({ id: String(candidate.id), hash, snapshot: cost });
          }
        }
        bytes += size;
        rows.push({
          id: String(candidate.id),
          parentId: candidate.parentId as string | null,
          type: String(candidate.type),
          timestamp: candidate.timestamp as string | null,
          offset: Number(candidate.offset),
          raw,
          ...(cost ? { cost } : {}),
        });
      }
      const last = rows.at(-1);
      return {
        rows,
        backfill,
        revision,
        nextAfter: last ? last.offset : candidates.length ? lastExamined : after,
        done: !stopped && candidates.length <= maxRows,
      };
    };
    const page = this.piHistoryBackfill ? readPage() : this.readTransaction(readPage);
    // 费用快照回填写库，不能留在只读快照里升级成写事务。
    if (page.backfill.length) {
      const costs = page.backfill.map((item) => ({ ...item, sourceId }));
      if (this.readOnly) this.piHistoryBackfill?.costs.push(...costs);
      else this.transaction(() => this.commitPiCostBackfill(costs));
    }
    return { rows: page.rows, nextAfter: page.nextAfter, done: page.done, revision: page.revision };
  }

  /** Compact, durable index of the latest history branch for cost reconciliation. */
  listPiCostRecords(sourceId: string, preparedRows?: PiCostEntry[], preparedOnly = false) {
    const source = this.db
      .prepare(`SELECT s.active_generation AS generation, g.offset
      FROM pi_sources s JOIN pi_generations g
      ON g.source_id = s.id AND g.generation = s.active_generation WHERE s.id = ?`)
      .get(sourceId);
    if (!source) throw new Error('Unknown pi source');
    const cached = this.db
      .prepare('SELECT generation, offset, version, records FROM pi_cost_views WHERE source_id = ?')
      .get(sourceId);
    if (
      cached &&
      cached.generation === source.generation &&
      cached.offset === source.offset &&
      cached.version === piCostViewVersion
    )
      return JSON.parse(String(cached.records)) as Array<Record<string, unknown>>;
    if (preparedOnly) throw new Error('Pi cost preparation expired');
    const rows = preparedRows ?? this.listPiCostEntries(sourceId);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const path = [] as typeof rows;
    const seen = new Set<string>();
    let entry = rows.at(-1);
    while (entry) {
      if (seen.has(entry.id)) throw new Error('Cycle in pi history');
      seen.add(entry.id);
      path.push(entry);
      if (entry.parentId === null) break;
      const parent = byId.get(entry.parentId);
      if (!parent) throw new Error('Missing pi history parent');
      entry = parent;
    }
    let activeProvider: string | undefined;
    const records = path.reverse().flatMap((row) => {
      if (row.type === 'model_change') {
        if (row.provider) activeProvider = row.provider;
        return [];
      }
      const message = row.raw.message;
      if (row.type !== 'message' || message.role !== 'assistant') return [];
      const provider = row.provider || activeProvider;
      if (row.provider) activeProvider = row.provider;
      const usage = message.usage as Record<string, unknown> | undefined;
      const number = (value: unknown) =>
        typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
      const input = number(usage?.input),
        cached = number(usage?.cacheRead),
        write = number(usage?.cacheWrite);
      return [
        {
          id: row.id,
          contentHash: row.contentHash,
          history: true,
          historyParentId: row.parentId,
          createdAt: row.timestamp ?? '',
          complete: true,
          responseId: message.responseId,
          ...(provider ? { provider } : {}),
          model:
            typeof message.responseModel === 'string' && message.responseModel.trim()
              ? message.responseModel
              : message.model,
          cost: row.cost ?? null,
          usage: {
            prompt_tokens:
              input !== undefined && cached !== undefined && write !== undefined
                ? input + cached + write
                : undefined,
            cached_tokens: cached,
            completion_tokens: number(usage?.output),
          },
        },
      ];
    });
    const encoded = JSON.stringify(records);
    if (this.deferCostWrites) {
      this.piHistoryBackfill?.views.push({
        sourceId,
        generation: source.generation as number,
        offset: source.offset as number,
        records: encoded,
      });
    } else {
      this.db
        .prepare(`INSERT INTO pi_cost_views (source_id,generation,offset,version,records) VALUES (?,?,?,?,?)
        ON CONFLICT(source_id) DO UPDATE SET generation=excluded.generation,offset=excluded.offset,version=excluded.version,records=excluded.records`)
        .run(
          sourceId,
          source.generation as number,
          source.offset as number,
          piCostViewVersion,
          encoded,
        );
    }
    return JSON.parse(encoded) as Array<Record<string, unknown>>;
  }

  private sessionCostSources() {
    return this.db
      .prepare(`SELECT s.id, s.session_id AS sessionId, s.active_generation AS generation,
      g.offset, s.path, json_extract(g.checkpoint, '$.header.parentSession') AS parentPath,
      EXISTS(SELECT 1 FROM pi_hidden h WHERE h.session_id = s.session_id) AS hidden
      FROM pi_sources s JOIN pi_generations g ON g.source_id=s.id AND g.generation=s.active_generation
      WHERE s.status <> 'cleaned' ORDER BY s.id`)
      .all();
  }

  private cloneParticipantSources(sources: ReturnType<Storage['sessionCostSources']>) {
    const parents = new Set(
      sources.map((source) => source.parentPath).filter((path) => typeof path === 'string'),
    );
    if (!parents.size) return [];
    return sources.filter(
      (source) =>
        typeof source.parentPath === 'string' ||
        (typeof source.path === 'string' && parents.has(source.path)),
    );
  }

  /**
   * Only sources participating in a parent/child clone link share deduplication state; regular
   * sessions keep their own per-session cache entries and do not invalidate the clone group.
   */
  private cloneGroupFingerprint(
    sources: ReturnType<Storage['sessionCostSources']>,
    cloneSources: ReturnType<Storage['sessionCostSources']>,
  ): string {
    const counts = new Map<string, number>();
    for (const source of sources) {
      const session = String(source.sessionId);
      counts.set(session, (counts.get(session) ?? 0) + 1);
    }
    const sessionRevisions = [...new Set(cloneSources.map((source) => String(source.sessionId)))]
      .sort()
      .map((session) => [session, counts.get(session) ?? 0, this.home().revision(session)]);
    return createHash('sha256')
      .update(JSON.stringify([sessionTotalsVersion, cloneSources, sessionRevisions]))
      .digest('hex');
  }

  sessionCostPreparation() {
    const sources = this.sessionCostSources();
    if (!sources.length) return [];
    const cloneSources = this.cloneParticipantSources(sources);
    const cloneIds = new Set(cloneSources.map((source) => String(source.id)));
    let clonesCached = false;
    if (cloneSources.length) {
      const fingerprint = this.cloneGroupFingerprint(sources, cloneSources);
      const cached = this.db
        .prepare('SELECT fingerprint FROM session_cost_totals WHERE scope = ?')
        .get('clones:group');
      clonesCached = cached?.fingerprint === fingerprint;
    }
    const prepared = new Map(
      this.db
        .prepare('SELECT source_id, generation, offset, version FROM pi_cost_views')
        .all()
        .map((row) => [String(row.source_id), row]),
    );
    const needed: Array<{ id: string; identity: boolean }> = [];
    for (const source of sources) {
      const id = String(source.id);
      const identity = cloneIds.has(id);
      if (identity && clonesCached) continue;
      const cost = prepared.get(id);
      const costReady =
        cost !== undefined &&
        cost.generation === source.generation &&
        cost.offset === source.offset &&
        cost.version === piCostViewVersion;
      let identityReady = !identity;
      if (identity) {
        const cached = this.cloneIdentities.get(id);
        identityReady =
          cached !== undefined &&
          cached.generation === source.generation &&
          cached.offset === source.offset;
      }
      if (!costReady || !identityReady) needed.push({ id, identity });
    }
    return needed;
  }

  cancelCostBatch(token: string): void {
    this.costBatches.delete(token);
  }

  prepareSessionCostBatch(
    token: string,
    sourceId: string,
    identity: boolean,
    sliceMs = 0,
  ): boolean {
    const source = this.db
      .prepare(`SELECT s.active_generation AS generation, g.offset
      FROM pi_sources s JOIN pi_generations g ON g.source_id=s.id AND g.generation=s.active_generation
      WHERE s.id=?`)
      .get(sourceId);
    if (!source) {
      this.costBatches.delete(token);
      return true;
    }
    let batch = this.costBatches.get(token);
    if (!batch) {
      const cached = this.db
        .prepare('SELECT generation, offset, version FROM pi_cost_views WHERE source_id=?')
        .get(sourceId);
      const identityCache = this.cloneIdentities.get(sourceId);
      if (
        cached?.generation === source.generation &&
        cached?.offset === source.offset &&
        cached?.version === piCostViewVersion &&
        (!identity ||
          (identityCache !== undefined &&
            identityCache.generation === source.generation &&
            identityCache.offset === source.offset))
      )
        return true;
      batch = {
        sourceId,
        identity,
        generation: source.generation,
        offset: source.offset,
        after: -1,
        rows: [],
      };
      this.costBatches.set(token, batch);
    }
    if (
      batch.sourceId !== sourceId ||
      batch.identity !== identity ||
      batch.generation !== source.generation ||
      batch.offset !== source.offset
    ) {
      this.costBatches.delete(token);
      return true;
    }
    const deadline = sliceMs > 0 ? performance.now() + sliceMs : 0;
    const maxPages = sliceMs > 0 ? 16 : 1;
    for (let pages = 0; pages < maxPages; pages++) {
      const rows = this.listPiCostEntries(sourceId, batch.after, 32);
      batch.rows.push(...rows);
      if (rows.length < 32) {
        try {
          this.prepareSessionCostSource(sourceId, identity, batch.rows);
        } finally {
          this.costBatches.delete(token);
        }
        return true;
      }
      const last = rows.at(-1);
      if (last) batch.after = last.offset;
      if (deadline === 0 || performance.now() >= deadline) return false;
    }
    return false;
  }

  prepareSessionCostSource(
    sourceId: string,
    identity: boolean,
    preparedRows?: PiCostEntry[],
  ): void {
    const source = this.db
      .prepare(
        `SELECT s.active_generation AS generation, g.offset FROM pi_sources s JOIN pi_generations g ON g.source_id=s.id AND g.generation=s.active_generation WHERE s.id=?`,
      )
      .get(sourceId);
    if (!source) return;
    this.listPiCostRecords(sourceId, preparedRows);
    if (!identity) return;
    const cached = this.cloneIdentities.get(sourceId);
    if (cached && cached.generation === source.generation && cached.offset === source.offset)
      return;
    const records = (preparedRows ?? this.listPiCostEntries(sourceId)).flatMap((entry) =>
      entry.type === 'message' && entry.raw.message.role === 'assistant'
        ? [{ id: entry.id, contentHash: entry.contentHash }]
        : [],
    );
    this.cloneIdentities.set(sourceId, {
      generation: source.generation,
      offset: source.offset,
      records,
    });
  }

  private clearOverviewSnapshot(invalidate = true): void {
    if (invalidate) this.overviewRevision++;
    this.db
      .prepare("DELETE FROM session_cost_totals WHERE scope IN ('clones:global', 'clones:group')")
      .run();
  }

  lastSessionCostTotals(): SessionCostTotal[] | null {
    const row = this.db
      .prepare(
        "SELECT summary FROM session_cost_totals WHERE scope IN ('overview:snapshot', 'clones:global') ORDER BY scope = 'overview:snapshot' DESC LIMIT 1",
      )
      .get();
    if (!row) return null;
    try {
      const value: unknown = JSON.parse(String(row.summary));
      return Array.isArray(value) ? (value as SessionCostTotal[]) : null;
    } catch {
      return null;
    }
  }

  homeOverviewSnapshot() {
    const revision = this.home().revision();
    const row = this.db
      .prepare(
        "SELECT summary,revision,fingerprint FROM session_cost_totals WHERE scope='overview:snapshot'",
      )
      .get();
    let metadata: { generatedAt?: string; revision?: string } = {};
    try {
      metadata = JSON.parse(String(row?.revision ?? '{}'));
    } catch {
      /* Older snapshots have no timestamp. */
    }
    return {
      totals: this.lastSessionCostTotals(),
      generatedAt: metadata.generatedAt ?? null,
      stale: !row || row.fingerprint !== sessionTotalsVersion || metadata.revision !== revision,
    };
  }

  private saveOverviewSnapshot(
    totals: SessionCostTotal[],
    revision = this.home().revision(),
  ): void {
    this.db
      .prepare(`INSERT INTO session_cost_totals (scope,fingerprint,summary,revision) VALUES ('overview:snapshot',?,?,?)
      ON CONFLICT(scope) DO UPDATE SET fingerprint=excluded.fingerprint,summary=excluded.summary,revision=excluded.revision`)
      .run(
        sessionTotalsVersion,
        JSON.stringify(totals),
        JSON.stringify({ generatedAt: new Date().toISOString(), revision }),
      );
  }

  /** Return false if any source changed while its cost data was being prepared. */
  private sessionCostsPrepared(): boolean {
    return this.sessionCostPreparation().length === 0;
  }

  listPreparedSessionCostTotals(): SessionCostTotal[] | null {
    return this.sessionCostsPrepared() ? this.listSessionCostTotals() : null;
  }

  cancelTotalsBatch(token: string): void {
    this.totalsBatches.delete(token);
  }

  nextTotalsBatch(
    token: string,
    sliceMs = 0,
  ): { done: boolean; result?: SessionCostTotal[] | null } {
    let batch = this.totalsBatches.get(token);
    if (!batch) {
      if (!this.sessionCostsPrepared()) return { done: true, result: null };
      batch = {
        sources: JSON.stringify(this.sessionCostSources()),
        revision: this.overviewRevision,
        homeRevision: this.home().revision(),
        iterator: this.sessionCostTotalsSteps(true),
      };
      this.totalsBatches.set(token, batch);
    }
    const deadline = sliceMs > 0 ? performance.now() + sliceMs : 0;
    const maxSteps = sliceMs > 0 ? 256 : 1;
    try {
      for (let steps = 0; steps < maxSteps; steps++) {
        const step = batch.iterator.next();
        if (step.done) {
          this.totalsBatches.delete(token);
          const result =
            batch.sources === JSON.stringify(this.sessionCostSources()) ? step.value : null;
          // Captures are the immutable metadata array read at iterator start. Concurrent request
          // writes make this a stale snapshot, but must not discard every completed calculation.
          if (result) this.saveOverviewSnapshot(result, batch.homeRevision);
          return { done: true, result };
        }
        if (deadline === 0 || performance.now() >= deadline) return { done: false };
      }
      return { done: false };
    } catch (error) {
      this.totalsBatches.delete(token);
      if (error instanceof Error && error.message === 'Pi cost preparation expired')
        return { done: true, result: null };
      throw error;
    }
  }

  /** Persist each session total against its active history and captured request summaries. */
  listSessionCostTotals(): SessionCostTotal[] {
    const iterator = this.sessionCostTotalsSteps();
    for (;;) {
      const step = iterator.next();
      if (step.done) {
        this.saveOverviewSnapshot(step.value);
        return step.value;
      }
    }
  }

  private summarizeCostRecords(records: readonly CostRecord[]): SessionCostTotal {
    let amount = 0,
      covered = 0;
    for (const record of records) {
      const cost = record.cost as { amount?: unknown } | null | undefined;
      if (typeof cost?.amount === 'number' && Number.isFinite(cost.amount) && cost.amount >= 0) {
        amount += cost.amount;
        covered++;
      }
    }
    return {
      amount,
      covered,
      count: records.length,
      ...sumUsage(records),
      modelUsage: modelUsageByDay(records),
    };
  }

  private snapshotSessionCostTotal(
    key: string,
    sessionId: string,
    sourceId: string | null,
    isConflictRow: boolean,
  ): SessionCostTotal {
    if (!isConflictRow) {
      const sourceInfo = sourceId
        ? (this.db
            .prepare(
              `SELECT s.id, s.active_generation AS generation, g.offset
              FROM pi_sources s LEFT JOIN pi_generations g
              ON g.source_id = s.id AND g.generation = s.active_generation
              WHERE s.id = ?`,
            )
            .get(sourceId) as { id?: string; generation?: number; offset?: number } | undefined)
        : undefined;
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify([
            sessionTotalsVersion,
            sourceInfo?.id,
            sourceInfo?.generation,
            sourceInfo?.offset,
            this.home().revision(sessionId),
          ]),
        )
        .digest('hex');
      const cached = this.db
        .prepare('SELECT fingerprint, summary FROM session_cost_totals WHERE scope = ?')
        .get(key);
      if (cached?.fingerprint === fingerprint) {
        return JSON.parse(String(cached.summary)) as SessionCostTotal;
      }
    }
    const actual = isConflictRow
      ? []
      : this.list([sessionId], true).map((record) => ({
          ...record.summary,
          branchId: record.branchId,
          createdAt: record.createdAt,
        }));
    let history: Array<Record<string, unknown>> = [];
    if (sourceId) {
      try {
        history = this.listPiCostRecords(sourceId);
      } catch {
        history = [];
      }
    }
    return this.summarizeCostRecords(reconcileSessionRecords(history, actual));
  }

  private *sessionCostTotalsSteps(preparedOnly = false): Generator<void, SessionCostTotal[], void> {
    const sources = this.sessionCostSources();
    type Captures = ReturnType<Storage['list']>;
    const sourcesBySession = new Map<string, typeof sources>();
    for (const source of sources) {
      const session = String(source.sessionId);
      const bucket = sourcesBySession.get(session) ?? [];
      bucket.push(source);
      sourcesBySession.set(session, bucket);
    }
    const scopes: {
      scope: string;
      source: (typeof sources)[number] | undefined;
      /** Session whose home revision keys this scope's cache; null for request-only captures. */
      session: string | null;
      /** Undefined means the captures are loaded only after the scope cache misses. */
      captures: Captures | undefined;
    }[] = [];
    const recordSessions = new Set<string>();
    // Captures without a session have no per-session index to resume from, and current databases
    // no longer produce them; keep the original materialization only for those legacy rows.
    const deletedCostKeys = new Set<string>();
    const deletedCostTotals: SessionCostTotal[] = [];
    if (
      this.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='deleted_session_costs'")
        .get()
    ) {
      for (const row of this.db.prepare('SELECT key, summary FROM deleted_session_costs').all()) {
        deletedCostKeys.add(String(row.key));
        try {
          deletedCostTotals.push(JSON.parse(String(row.summary)) as SessionCostTotal);
        } catch {
          /* Ignore malformed rows. */
        }
      }
    }
    const trashedLoomSessions = new Set<string>(
      this.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_trash'")
        .get()
        ? this.db
            .prepare("SELECT session_id FROM session_trash WHERE kind='loom'")
            .all()
            .map((row) => String(row.session_id))
        : [],
    );
    const unscoped = this.db
      .prepare('SELECT 1 AS present FROM records WHERE session_id IS NULL LIMIT 1')
      .get();
    if (unscoped) {
      const captures = this.list(undefined, true);
      const grouped = new Map<string, Captures>();
      for (const record of captures) {
        const id = record.sessionId ?? `request:${record.id}`;
        const bucket = grouped.get(id) ?? [];
        bucket.push(record);
        grouped.set(id, bucket);
      }
      for (const [session, records] of grouped) {
        recordSessions.add(session);
        if (trashedLoomSessions.has(session) && deletedCostKeys.has(`session:${session}`)) continue;
        const matching = sourcesBySession.get(session) ?? [];
        if (matching.length === 1 && matching[0]?.hidden) continue;
        scopes.push({
          scope: `session:${session}`,
          source: matching.length === 1 ? matching[0] : undefined,
          session: null,
          captures: records,
        });
      }
    } else {
      // Narrow index-only enumeration: one row per session instead of every capture row, so the
      // scope list is known before any transaction is opened.
      const rows = this.db
        .prepare(`SELECT session_id AS session, MAX(created_at) AS latest FROM records
        WHERE session_id IS NOT NULL GROUP BY session_id ORDER BY latest DESC, session_id`)
        .all();
      for (const row of rows) {
        const session = String(row.session);
        recordSessions.add(session);
        if (trashedLoomSessions.has(session) && deletedCostKeys.has(`session:${session}`)) continue;
        const matching = sourcesBySession.get(session) ?? [];
        if (matching.length === 1 && matching[0]?.hidden) continue;
        scopes.push({
          scope: `session:${session}`,
          source: matching.length === 1 ? matching[0] : undefined,
          session,
          captures: undefined,
        });
      }
    }
    for (const source of sources) {
      const session = String(source.sessionId);
      if (trashedLoomSessions.has(session) && deletedCostKeys.has(`session:${session}`)) continue;
      if (source.hidden && sourcesBySession.get(session)?.length === 1) continue;
      if (sourcesBySession.get(session)?.length === 1 && recordSessions.has(session)) continue;
      scopes.push({
        scope: `source:${String(source.id)}`,
        source,
        session: null,
        captures: [],
      });
    }
    const readCache = this.db.prepare(
      'SELECT fingerprint, summary FROM session_cost_totals WHERE scope = ?',
    );
    const writeCache =
      this.db.prepare(`INSERT INTO session_cost_totals (scope,fingerprint,summary,revision)
      VALUES (?,?,?,?)
      ON CONFLICT(scope) DO UPDATE SET fingerprint=excluded.fingerprint,summary=excluded.summary,
      revision=excluded.revision`);
    const toActual = (record: Captures[number]) => ({
      ...record.summary,
      branchId: record.branchId,
      createdAt: record.createdAt,
    });
    const summarizeRecords = (records: readonly CostRecord[]): SessionCostTotal =>
      this.summarizeCostRecords(records);
    const cloneSources = this.cloneParticipantSources(sources);
    const cloneIds = new Set(cloneSources.map((source) => String(source.id)));
    const cloneScopes: typeof scopes = [];
    const regularScopes: typeof scopes = [];
    for (const item of scopes) {
      if (item.source && cloneIds.has(String(item.source.id))) cloneScopes.push(item);
      else regularScopes.push(item);
    }
    const totals: SessionCostTotal[] = [];
    if (cloneSources.length) {
      const groupFingerprint = this.cloneGroupFingerprint(sources, cloneSources);
      const cached = readCache.get('clones:group');
      if (cached?.fingerprint === groupFingerprint) {
        totals.push(...(JSON.parse(String(cached.summary)) as SessionCostTotal[]));
        yield;
      } else {
        const historyBySource: ReturnType<Storage['listPiCostRecords']>[] = [];
        for (const source of cloneSources) {
          historyBySource.push(this.listPiCostRecords(String(source.id), undefined, preparedOnly));
          yield;
        }
        // Clone files contain all branches, including replies no longer on the parent's current branch.
        const identityBySource = cloneSources.map((source) => {
          const id = String(source.id);
          const cachedIdentity = this.cloneIdentities.get(id);
          if (
            !cachedIdentity ||
            cachedIdentity.generation !== source.generation ||
            cachedIdentity.offset !== source.offset
          ) {
            if (preparedOnly) throw new Error('Pi cost preparation expired');
            this.prepareSessionCostSource(id, true);
          }
          return this.cloneIdentities.get(id)?.records ?? [];
        });
        const cloned = yield* reconcileClonedHistorySteps(
          cloneSources.map((source, index) => ({
            path: String(source.path),
            ...(typeof source.parentPath === 'string' ? { parentPath: source.parentPath } : {}),
            records: identityBySource[index] ?? [],
          })),
        );
        const indexById = new Map(cloneSources.map((source, index) => [String(source.id), index]));
        const seen = new Set<string>();
        const cloneTotals: SessionCostTotal[] = [];
        const pendingCaptures = new Map<string, Captures>();
        for (let at = 0; at < cloneScopes.length; at++) {
          const item = cloneScopes[at];
          if (!item) break;
          const { source } = item;
          let records = item.captures;
          if (records === undefined) {
            const session = item.session as string;
            if (!pendingCaptures.has(session)) {
              const sessions: string[] = [];
              for (
                let next = at;
                next < cloneScopes.length && sessions.length < costCaptureBatch;
                next++
              ) {
                const candidate = cloneScopes[next];
                if (!candidate || candidate.captures !== undefined || candidate.session === null)
                  break;
                sessions.push(candidate.session);
              }
              const grouped = new Map<string, Captures>();
              for (const record of this.list(sessions, true)) {
                const id = record.sessionId as string;
                const bucket = grouped.get(id) ?? [];
                bucket.push(record);
                grouped.set(id, bucket);
              }
              for (const id of sessions) pendingCaptures.set(id, grouped.get(id) ?? []);
            }
            records = pendingCaptures.get(session) ?? [];
            pendingCaptures.delete(session);
          }
          const index = source ? indexById.get(String(source.id)) : undefined;
          const history = index === undefined ? [] : (historyBySource[index] ?? []);
          const keys = new Map(
            (index === undefined ? [] : (cloned[index] ?? [])).map((entry) => [
              JSON.stringify([entry.id, entry.contentHash]),
              entry.globalKey,
            ]),
          );
          const actual = records.map(toActual);
          const matched = reconcileSessionRecords(history, actual);
          const unique = matched.filter((record) => {
            const raw = record as Record<string, unknown>;
            const key = keys.get(JSON.stringify([raw.id, raw.contentHash]));
            if (!key) return true;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });
          cloneTotals.push(summarizeRecords(unique));
          yield;
        }
        writeCache.run('clones:group', groupFingerprint, JSON.stringify(cloneTotals), '');
        totals.push(...cloneTotals);
      }
    }
    for (const item of regularScopes) {
      const { scope, source } = item;
      let records = item.captures;
      let fingerprint: string | undefined;
      if (records === undefined) {
        // Session captures are read only when this scope's cache is stale. The revision is bumped
        // by triggers on records, sources, hidden flags and cost rows for this session.
        fingerprint = createHash('sha256')
          .update(
            JSON.stringify([
              sessionTotalsVersion,
              source?.id,
              source?.generation,
              source?.offset,
              this.home().revision(item.session as string),
            ]),
          )
          .digest('hex');
        const cached = readCache.get(scope);
        if (cached?.fingerprint === fingerprint) {
          totals.push(JSON.parse(String(cached.summary)) as SessionCostTotal);
          yield;
          continue;
        }
        records = this.list([item.session as string], true);
      }
      const actual = records.map(toActual);
      fingerprint ??= createHash('sha256')
        .update(
          JSON.stringify([
            sessionTotalsVersion,
            source?.id,
            source?.generation,
            source?.offset,
            actual,
          ]),
        )
        .digest('hex');
      const cached = readCache.get(scope);
      if (cached?.fingerprint === fingerprint) {
        totals.push(JSON.parse(String(cached.summary)) as SessionCostTotal);
        yield;
        continue;
      }
      const history = source
        ? this.listPiCostRecords(String(source.id), undefined, preparedOnly)
        : [];
      const matched = reconcileSessionRecords(history, actual);
      const total = summarizeRecords(matched);
      // 与首页排序时的 revision 表达式对齐：generation:offset:条数:最后时间。对不上就说明缓存比
      // 最新请求旧，排序时不再拿它当金额（否则分页会按过期金额重复或漏行）。
      const requests = records.length;
      // 时间戳是字符串，不能用 Math.max 比较。
      let updated = '';
      for (const record of records) {
        if (record.createdAt > updated) updated = record.createdAt;
      }
      const revision = [
        source?.generation ?? '',
        source?.offset ?? '',
        requests,
        requests === 0 ? '' : updated,
      ].join(':');
      writeCache.run(scope, fingerprint, JSON.stringify(total), revision);
      totals.push(total);
      yield;
    }
    if (deletedCostTotals.length) totals.push(...deletedCostTotals);
    return totals;
  }

  hidePiSession(
    sessionId: string,
    baseline?: {
      sourceId: string;
      generation: number;
      offset: number;
      identity: string;
      hash?: string;
    },
  ): void {
    this.transaction(() => {
      if (baseline) {
        const source = this.db
          .prepare('SELECT session_id, identity, active_generation FROM pi_sources WHERE id = ?')
          .get(baseline.sourceId);
        const progress = this.getPiProgress(baseline.sourceId, baseline.generation);
        if (
          !source ||
          source.session_id !== sessionId ||
          source.identity !== baseline.identity ||
          Number(source.active_generation) !== baseline.generation ||
          progress === undefined ||
          !Number.isSafeInteger(baseline.offset) ||
          baseline.offset < progress
        )
          throw new Error('Invalid pi hide baseline');
      }
      this.clearOverviewSnapshot();
      this.db
        .prepare(`INSERT INTO pi_hidden (session_id, source_id, generation, baseline_offset, baseline_identity, baseline_hash) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET source_id=excluded.source_id, generation=excluded.generation,
      baseline_offset=excluded.baseline_offset, baseline_identity=excluded.baseline_identity, baseline_hash=excluded.baseline_hash`)
        .run(
          sessionId,
          baseline?.sourceId ?? null,
          baseline?.generation ?? null,
          baseline?.offset ?? null,
          baseline?.identity ?? null,
          baseline?.hash ?? null,
        );
    });
  }

  listHiddenPiSessions() {
    return this.db
      .prepare(
        'SELECT session_id AS sessionId, source_id AS sourceId, generation, baseline_offset AS baselineOffset, baseline_identity AS baselineIdentity, baseline_hash AS baselineHash FROM pi_hidden ORDER BY session_id',
      )
      .all();
  }

  restorePiSession(sessionId: string): boolean {
    return (
      Number(this.db.prepare('DELETE FROM pi_hidden WHERE session_id = ?').run(sessionId).changes) >
      0
    );
  }

  restorePiSessionForActivity(
    sessionId: string,
    sourceId: string,
    generation: number,
    identity: string,
    offset: number,
  ): boolean {
    return (
      Number(
        this.db
          .prepare(`DELETE FROM pi_hidden WHERE session_id = ? AND source_id = ? AND generation = ?
      AND baseline_identity = ? AND baseline_offset IS NOT NULL AND baseline_offset <= ?
      AND EXISTS (SELECT 1 FROM pi_sources WHERE id = ? AND session_id = ? AND identity = ? AND active_generation = ? AND status = 'available')
      AND (SELECT COUNT(*) FROM pi_sources WHERE session_id = pi_hidden.session_id) = 1
      AND EXISTS (SELECT 1 FROM pi_entries WHERE source_id = ? AND generation = ? AND offset = ?
        AND type IN ('message', 'custom_message', 'branch_summary', 'compaction', 'context_edit'))`)
          .run(
            sessionId,
            sourceId,
            generation,
            identity,
            offset,
            sourceId,
            sessionId,
            identity,
            generation,
            sourceId,
            generation,
            offset,
          ).changes,
      ) > 0
    );
  }

  piCleanupRevision(sessionId: string): string {
    // Compare lightweight record metadata and immutable content references without opening bodies.
    const hash = createHash('sha256');
    for (const row of this.db
      .prepare(`SELECT rowid, id, status, branch_id, created_at, error, summary, request,
        forwarded_request, response, raw_response, raw_shared, question FROM records
        WHERE session_id = ? ORDER BY id`)
      .iterate(sessionId))
      hash.update(JSON.stringify(row));
    return hash.digest('hex');
  }

  private matchesPiCleanupDiscovery(proof: PiCleanupProof): boolean {
    try {
      for (const { path, stamp } of proof.inspected)
        if (piScanStamp(lstatSync(path, { bigint: true })) !== stamp) return false;
      for (const root of proof.roots) {
        if (
          realpathSync.native(root.path) !== root.path ||
          realpathSync.native(root.configured) !== root.path ||
          this.db.prepare('SELECT identity FROM pi_roots WHERE path = ?').get(root.path)
            ?.identity !== root.identity
        )
          return false;
        const info = statSync(root.path);
        if (!info.isDirectory() || `${info.dev}:${info.ino}` !== root.identity) return false;
      }
      return !lstatSync(proof.sourcePath, { throwIfNoEntry: false });
    } catch {
      return false;
    }
  }

  cleanupMissingPiSource(sourceId: string, identity: string, generation: number): boolean;
  cleanupMissingPiSource(
    sourceId: string,
    identity: string,
    generation: number,
    proof?: PiCleanupProof,
  ): boolean | Promise<boolean>;
  cleanupMissingPiSource(
    sourceId: string,
    identity: string,
    generation: number,
    proof?: PiCleanupProof,
  ): boolean | Promise<boolean> {
    if (proof) return this.cleanupVerifiedPiSource(sourceId, identity, generation, proof);
    const cleaned = this.transaction(() => this.stagePiCleanup(sourceId, identity, generation));
    if (cleaned) this.overviewRevision++;
    return cleaned;
  }

  private async cleanupVerifiedPiSource(
    sourceId: string,
    identity: string,
    generation: number,
    proof: PiCleanupProof,
  ): Promise<boolean> {
    const watchers: FSWatcher[] = [];
    const invalidate = () => Atomics.compareExchange(proof.activity, 0, 0, 1);
    try {
      // Subscribe before checking stamps so earlier observations stay covered during the sweep.
      try {
        for (const path of new Set(proof.inspected.map((item) => item.path))) {
          const watcher = watch(path, { persistent: false }, invalidate);
          watchers.push(watcher);
          watcher.on('error', invalidate);
        }
      } catch {
        return false;
      }
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (
          !this.stagePiCleanup(sourceId, identity, generation, proof) ||
          !this.matchesPiCleanupDiscovery(proof)
        )
          return false;
        // AsyncStorage keeps this writer job exclusive until its reply. Cross a poll cycle
        // while the delete is tentative so changes queued during the sweep can veto it, then
        // re-check stamps directly for platforms with asynchronous watchers (e.g. macOS FSEvents).
        await immediate();
        await immediate();
        if (
          !this.matchesPiCleanupDiscovery(proof) ||
          Atomics.compareExchange(proof.activity, 0, 0, 2) !== 0
        )
          return false;
        this.db.exec('COMMIT');
        this.overviewRevision++;
        return true;
      } finally {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
      }
    } finally {
      for (const watcher of watchers) watcher.close();
    }
  }

  private stagePiCleanup(
    sourceId: string,
    identity: string,
    generation: number,
    proof?: PiCleanupProof,
  ): boolean {
    const source = this.db
      .prepare(
        'SELECT session_id, identity, status, active_generation, root, path FROM pi_sources WHERE id = ?',
      )
      .get(sourceId);
    if (
      !source ||
      source.identity !== identity ||
      (source.status !== 'missing' && !(proof && source.status === 'available')) ||
      Number(source.active_generation) !== generation
    )
      return false;
    const sessionId = String(source.session_id);
    if (
      Number(
        this.db.prepare('SELECT COUNT(*) AS n FROM pi_sources WHERE session_id = ?').get(sessionId)
          ?.n,
      ) !== 1
    )
      return false;
    if (
      this.db
        .prepare("SELECT 1 FROM records WHERE session_id = ? AND status = 'in_progress'")
        .get(sessionId)
    )
      throw new Error('Pi session has requests in progress');
    if (
      proof &&
      (Atomics.load(proof.activity, 0) !== 0 ||
        source.path !== proof.sourcePath ||
        !proof.roots.some((root) => root.path === source.root) ||
        this.piCleanupRevision(sessionId) !== proof.revision)
    )
      return false;
    this.clearOverviewSnapshot(false);
    this.db
      .prepare(
        'INSERT OR IGNORE INTO deleted_requests(id) SELECT id FROM records WHERE session_id=?',
      )
      .run(sessionId);
    this.db
      .prepare(`INSERT OR IGNORE INTO deleted_requests(id)
    SELECT json_extract(summary,'$.piRequestId') FROM records WHERE session_id=?
    AND json_type(summary,'$.piRequestId')='text'`)
      .run(sessionId);
    this.db
      .prepare(`INSERT OR IGNORE INTO deleted_requests(id)
    SELECT merged.value FROM records, json_each(records.summary,'$.piMergedHistoryIds') merged
    WHERE records.session_id=? AND merged.type='text'`)
      .run(sessionId);
    this.db.prepare('DELETE FROM records WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM pi_cost_views WHERE source_id = ?').run(sourceId);
    this.db
      .prepare(
        `DELETE FROM session_cost_totals WHERE scope IN (?, ?, ?, ?, ?) OR scope LIKE 'clone:source:%'`,
      )
      .run(
        `source:${sourceId}`,
        `row:source:${sourceId}`,
        `session:${sessionId}`,
        'clones:global',
        'clones:group',
      );
    this.db.prepare('DELETE FROM pi_costs WHERE source_id = ?').run(sourceId);
    this.db.prepare('DELETE FROM pi_generations WHERE source_id = ?').run(sourceId);
    this.db.prepare('DELETE FROM pi_hidden WHERE session_id = ?').run(sessionId);
    this.db.prepare("UPDATE pi_sources SET status = 'cleaned' WHERE id = ?").run(sourceId);
    this.collectGarbage();
    return true;
  }

  /** Only after a fresh discovery and draining work submitted before cleanup. */
  rebindCleanedPiSource(sourceId: string, identity: string): boolean {
    return this.transaction(() => {
      const result = this.db
        .prepare(
          "UPDATE pi_sources SET status = 'available', active_generation = 0 WHERE id = ? AND identity = ? AND status = 'cleaned'",
        )
        .run(sourceId, identity);
      if (Number(result.changes) === 0) return false;
      this.db
        .prepare('INSERT INTO pi_generations (source_id, generation) VALUES (?, 0)')
        .run(sourceId);
      return true;
    });
  }

  setPiSyncState(state: PiSyncState): void {
    this.db
      .prepare(`INSERT INTO pi_sync_state (id, phase, completed, failed, error, failures) VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET phase=excluded.phase, completed=excluded.completed, failed=excluded.failed, error=excluded.error, failures=excluded.failures`)
      .run(
        state.phase,
        state.completed,
        state.failed,
        state.error,
        JSON.stringify(state.failures ?? []),
      );
  }

  getPiSyncState(): PiSyncState | undefined {
    const row = this.db
      .prepare('SELECT phase, completed, failed, error, failures FROM pi_sync_state WHERE id = 1')
      .get();
    if (!row) return undefined;
    return {
      phase: String(row.phase),
      completed: Number(row.completed),
      failed: Number(row.failed),
      error: row.error === null ? null : String(row.error),
      failures: JSON.parse(String(row.failures)),
    };
  }

  /** Report the journaling state without touching the database. */
  maintenance(): StorageMaintenance {
    const journalMode = String(this.db.prepare('PRAGMA journal_mode').get()?.journal_mode);
    const synchronous = Number(this.db.prepare('PRAGMA synchronous').get()?.synchronous);
    const pageCount = Number(this.db.prepare('PRAGMA page_count').get()?.page_count);
    const pageSize = Number(this.db.prepare('PRAGMA page_size').get()?.page_size);
    return {
      sampledAt: new Date().toISOString(),
      journalMode,
      synchronous,
      walBytes: this.walBytes(),
      pageCount,
      pageSize,
      checkpoint: this.lastCheckpoint,
    };
  }

  /**
   * Fold the WAL back into the database file. `truncate` is the only mode that reports
   * `busy` while another connection still holds a read transaction open.
   */
  checkpoint(mode: 'passive' | 'truncate' = 'passive', budgetMs?: number): CheckpointState {
    if (this.path === ':memory:') return { busy: false, log: -1, checkpointed: -1 };
    return this.withBusyBudget(budgetMs, () => {
      const row = this.db.prepare(`PRAGMA wal_checkpoint(${mode.toUpperCase()})`).get();
      this.lastCheckpoint = {
        busy: Number(row?.busy) !== 0,
        log: Number(row?.log),
        checkpointed: Number(row?.checkpointed),
      };
      return this.lastCheckpoint;
    });
  }

  private walBytes(): number {
    if (this.path === ':memory:') return 0;
    try {
      return statSync(`${this.path}-wal`).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }
  }

  /** WAL 里是最近的正文；数据目录可能沿用宽松权限，因此伴随文件也要收紧。 */
  private restrictJournalFiles(): void {
    if (this.path === ':memory:') return;
    for (const suffix of ['-wal', '-shm']) {
      try {
        chmodSync(`${this.path}${suffix}`, 0o600);
      } catch {
        // 文件可能在 checkpoint 后消失，权限收紧失败不影响可用性。
      }
    }
  }

  private verifyJournaling(): void {
    if (this.path === ':memory:') return;
    const mode = String(this.db.prepare('PRAGMA journal_mode').get()?.journal_mode);
    if (mode !== 'wal') throw new Error(`Expected WAL journaling, got ${mode}`);
    const synchronous = Number(this.db.prepare('PRAGMA synchronous').get()?.synchronous);
    if (synchronous !== 2) throw new Error(`Expected synchronous=FULL, got ${synchronous}`);
  }

  close(): void {
    if (this.readOnly) {
      this.db.close();
      return;
    }
    // Leaving a large WAL behind would cost time on the next start, so fold it in first.
    // The wait is bounded: a still-busy checkpoint keeps the files and is not an error.
    try {
      if (this.db.isOpen) this.checkpoint('truncate', 100);
      this.restrictJournalFiles();
    } catch {
      // Closing must not fail because a reader held the WAL open.
    }
    this.db.close();
  }
}

/** Open a backup read-only and check its integrity and schema version. */
export function verifyBackup(path: string): { integrity: string; version: number } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const integrity = String(db.prepare('PRAGMA integrity_check').get()?.integrity_check);
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
    return { integrity, version };
  } finally {
    db.close();
  }
}
