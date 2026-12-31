import { chmodSync, closeSync, existsSync, openSync, statSync } from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { CanonicalTurn } from './agent-history.ts';
import type { KnownAgentId } from './agent-registry.ts';
import type { AuditInfo } from './audit-turns.ts';
import {
  type DynamicPriceCatalog,
  getDynamicPriceCatalog,
  setDynamicPriceCatalog,
} from './cost.ts';
import type { DshRequestImport } from './dsh-history.ts';
import {
  HomeIndex,
  type HomeSessionAgentFilter,
  type HomeSessionEnvFilter,
  type HomeSessionQuickFilter,
  type HomeSessionRow,
  type HomeSessionView,
} from './home-index.ts';
import type { PiRequestImport } from './pi-reconstructed.ts';
import type { PiReplayRecord } from './pi-request-journal.ts';
import {
  type AgentImportOutcome,
  type AgentSourceRow,
  type AgentSyncFailure,
  type AgentSyncState,
  type AntigravityProjectionPruneInput,
  allowCleanedAgentSession as allowCleanedAgentSessionImpl,
  getAgentSyncState as getAgentSyncStateImpl,
  importAgentRequests as importAgentRequestsImpl,
  listAgentSources as listAgentSourcesImpl,
  markAgentSourcesMissing as markAgentSourcesMissingImpl,
  pruneStaleAntigravityProjection as pruneStaleAntigravityProjectionImpl,
  setAgentSyncState as setAgentSyncStateImpl,
  type UpsertAgentSourceInput,
  upsertAgentSource as upsertAgentSourceImpl,
} from './storage-agents.ts';
import { jsonHash } from './storage-codec.ts';
import {
  type CompactStepOptions,
  type CompactStepResult,
  compactStorageStep,
} from './storage-compact.ts';
import { ContentStore } from './storage-content.ts';
import {
  clearOverviewSnapshot as clearOverviewSnapshotImpl,
  commitPiCostBackfill as commitPiCostBackfillImpl,
  commitPiHistoryBackfill as commitPiHistoryBackfillImpl,
  createStorageCostState,
  homeOverviewSnapshot as homeOverviewSnapshotImpl,
  lastSessionCostTotals as lastSessionCostTotalsImpl,
  listPiCostEntries as listPiCostEntriesImpl,
  listPiCostRecords as listPiCostRecordsImpl,
  listPreparedSessionCostTotals as listPreparedSessionCostTotalsImpl,
  listSessionCostTotals as listSessionCostTotalsImpl,
  nextTotalsBatch as nextTotalsBatchImpl,
  prepareSessionCostBatch as prepareSessionCostBatchImpl,
  prepareSessionCostSource as prepareSessionCostSourceImpl,
  type StorageCostContext,
  savePiCost as savePiCostImpl,
  saveRequestCost as saveRequestCostImpl,
  sessionCostPreparation as sessionCostPreparationImpl,
  snapshotSessionCostTotal as snapshotSessionCostTotalImpl,
  snapshotSessionRecordsCostTotal as snapshotSessionRecordsCostTotalImpl,
  sourceHistoryCoverage as sourceHistoryCoverageImpl,
} from './storage-costs.ts';
import {
  allowCleanedDshSession as allowCleanedDshSessionImpl,
  type DshSourceRow,
  type DshSyncFailure,
  type DshSyncState,
  getDshSyncState as getDshSyncStateImpl,
  importDshRequests as importDshRequestsImpl,
  listDshSources as listDshSourcesImpl,
  markDshSourcesMissing as markDshSourcesMissingImpl,
  setDshSyncState as setDshSyncStateImpl,
  type UpsertDshSourceInput,
  upsertDshSource as upsertDshSourceImpl,
} from './storage-dsh.ts';
import {
  applySessionContextEdit as applySessionContextEditImpl,
  getActiveContextEditForProxy as getActiveContextEditForProxyImpl,
  getLoomSettings as getLoomSettingsImpl,
  getSessionContextEdit as getSessionContextEditImpl,
  listContextPresets as listContextPresetsImpl,
  resetSessionContextEditDraft as resetSessionContextEditDraftImpl,
  saveSessionContextEditDraft as saveSessionContextEditDraftImpl,
  setSessionContextEditEnabled as setSessionContextEditEnabledImpl,
  updateLoomSettings as updateLoomSettingsImpl,
} from './storage-edits.ts';
import { isTransientStorageError } from './storage-errors.ts';
import {
  buildHomeRows as buildHomeRowsImpl,
  type DeferredPurgeArtifact,
  type DeferredPurgeGuard,
  type DeleteHomeSessionsOptions,
  deleteHomeSessions as deleteHomeSessionsImpl,
  getDeferredPurgeGuard as getDeferredPurgeGuardImpl,
  getTrashedSession as getTrashedSessionImpl,
  type HomeDeleteAgentSourceCandidate,
  type HomeDeleteDshSourceCandidate,
  type HomeDeletePiSourceCandidate,
  type HomeSessionDeleteInput,
  homeSessionPage as homeSessionPageImpl,
  listExpiredTrashedSessions as listExpiredTrashedSessionsImpl,
  listTrashedSessions as listTrashedSessionsImpl,
  purgeExpiredTrash as purgeExpiredTrashImpl,
  purgeTrashedSessions as purgeTrashedSessionsImpl,
  resolveHomeDeleteAgentSources as resolveHomeDeleteAgentSourcesImpl,
  resolveHomeDeleteDshSources as resolveHomeDeleteDshSourcesImpl,
  resolveHomeDeletePiSources as resolveHomeDeletePiSourcesImpl,
  restoreTrashedSession as restoreTrashedSessionImpl,
  type StorageHomeContext,
  sessionRecordPage as sessionRecordPageImpl,
  type TrashedSessionRecord,
} from './storage-home.ts';
import { validateLegacyVersionZero } from './storage-migration-legacy.ts';
import { assertNoPendingMigration } from './storage-migration-state.ts';
import {
  activatePiGeneration as activatePiGenerationImpl,
  beginPiGeneration as beginPiGenerationImpl,
  bindPiRoot as bindPiRootImpl,
  capturedPiSessions as capturedPiSessionsImpl,
  cleanupMissingPiSource as cleanupMissingPiSourceImpl,
  commitPiBatch as commitPiBatchImpl,
  copyPiGenerationBatch as copyPiGenerationBatchImpl,
  deletePiPayloads as deletePiPayloadsImpl,
  discardPiGeneration as discardPiGenerationImpl,
  getPiCheckpoint as getPiCheckpointImpl,
  getPiProgress as getPiProgressImpl,
  getPiSourceRef as getPiSourceRefImpl,
  getPiSyncState as getPiSyncStateImpl,
  hidePiSession as hidePiSessionImpl,
  listHiddenPiSessions as listHiddenPiSessionsImpl,
  listPiEntriesBatch as listPiEntriesBatchImpl,
  listPiEntries as listPiEntriesImpl,
  listPiEntryPreview as listPiEntryPreviewImpl,
  listPiGenerations as listPiGenerationsImpl,
  listPiPayloads as listPiPayloadsImpl,
  listPiSourceRefs as listPiSourceRefsImpl,
  listPiSources as listPiSourcesImpl,
  mergePiGeneration as mergePiGenerationImpl,
  piCleanupRevision as piCleanupRevisionImpl,
  piHistoryRevision as piHistoryRevisionImpl,
  piSourcePage as piSourcePageImpl,
  prunePiGenerations as prunePiGenerationsImpl,
  purgeCapturedPiHistory as purgeCapturedPiHistoryImpl,
  putPiPayload as putPiPayloadImpl,
  putPiSource as putPiSourceImpl,
  readPiPayload as readPiPayloadImpl,
  rebindCleanedPiSource as rebindCleanedPiSourceImpl,
  restorePiSessionForActivity as restorePiSessionForActivityImpl,
  restorePiSession as restorePiSessionImpl,
  type StoragePiContext,
  savePiVerifiedFile as savePiVerifiedFileImpl,
  setPiSyncState as setPiSyncStateImpl,
  stagePiAppend as stagePiAppendImpl,
} from './storage-pi.ts';
import {
  auditBranchId as auditBranchIdImpl,
  backfillAudit as backfillAuditImpl,
  comparePreviousRequest as comparePreviousRequestImpl,
  compareRequests as compareRequestsImpl,
  completeRecord as completeRecordImpl,
  createRecord as createRecordImpl,
  createStorageRequestState,
  deleteRecord as deleteRecordImpl,
  getRecordDetail as getRecordDetailImpl,
  getRecord as getRecordImpl,
  importPiRequests as importPiRequestsImpl,
  listRecords as listRecordsImpl,
  previousRecordId as previousRecordIdImpl,
  pruneRecords as pruneRecordsImpl,
  recordStatus as recordStatusImpl,
  releaseRecordBodies as releaseRecordBodiesImpl,
  replayPiRequestOutcome as replayPiRequestOutcomeImpl,
  type StorageRequestContext,
} from './storage-requests.ts';
import {
  assertCurrentStorageSchema,
  createStorageSchema,
  legacySchemaError,
  restartRecoveryError,
  storageSchemaVersion,
} from './storage-schema.ts';
import { type SnapshotEntry, SnapshotStore } from './storage-snapshots.ts';
import {
  type CheckpointState,
  type Completion,
  type CostSnapshot,
  type CreateRecord,
  cloneJson,
  defaultBusyTimeoutMs,
  type HomeSessionSort,
  type HomeSortDirection,
  initBusyTimeoutMs,
  type PiBatch,
  type PiCheckpoint,
  type PiCleanupDiscovery,
  type PiCleanupProof,
  type PiCostBackfill,
  type PiCostEntry,
  type PiEntry,
  type PiEntryBatch,
  type PiEntryRow,
  type PiGeneration,
  type PiHistoryBackfill,
  type PiMerge,
  type PiReplayOutcome,
  type PiSource,
  type PiSourceRef,
  type PiSyncFailure,
  type PiSyncState,
  type PrunePolicy,
  type PruneResult,
  pruneResult,
  pruneSelection,
  type QueuedRecordWrite,
  type RecordBodies,
  type RequestBody,
  type Row,
  type SessionCostTotal,
  type StorageMaintenance,
  type VerifiedPiRoot,
} from './storage-types.ts';

export type {
  AgentImportOutcome,
  AgentSourceRow,
  AgentSyncFailure,
  AgentSyncState,
  CheckpointState,
  Completion,
  CostSnapshot,
  CreateRecord,
  DshSourceRow,
  DshSyncFailure,
  DshSyncState,
  HomeSessionSort,
  HomeSortDirection,
  PiBatch,
  PiCheckpoint,
  PiCleanupDiscovery,
  PiCleanupProof,
  PiCostEntry,
  PiEntry,
  PiEntryBatch,
  PiEntryRow,
  PiGeneration,
  PiHistoryBackfill,
  PiMerge,
  PiReplayOutcome,
  PiSource,
  PiSourceRef,
  PiSyncFailure,
  PiSyncState,
  QueuedRecordWrite,
  RequestBody,
  StorageMaintenance,
  UpsertAgentSourceInput,
  UpsertDshSourceInput,
  VerifiedPiRoot,
};

export class Storage {
  private unitLookup: StatementSync | undefined;
  private unitInsert: StatementSync | undefined;
  private readonly requestState = createStorageRequestState();
  private cachedRequestContext: StorageRequestContext | undefined;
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
  private readonly costState = createStorageCostState();
  private cachedCostContext: StorageCostContext | undefined;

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
        setDynamicPriceCatalog(this.readPersistedPiModelPrices());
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
      if (!this.homeWorker) {
        if (!memory && !existed && version === 0) {
          // New databases enable incremental auto-vacuum so online compaction and prunes
          // can return freed pages to the OS without requiring an offline VACUUM.
          this.db.exec('PRAGMA auto_vacuum = INCREMENTAL');
        }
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
      }
      this.hasPiProvider = this.db
        .prepare('PRAGMA table_info(pi_entries)')
        .all()
        .some((column) => column.name === 'provider');
      this.content = new ContentStore(this.db);
      this.snapshots = new SnapshotStore(this.db, this.content);
      setDynamicPriceCatalog(this.readPersistedPiModelPrices());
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

  private requestContext(): StorageRequestContext {
    this.cachedRequestContext ??= {
      db: this.db,
      content: this.content,
      snapshots: this.snapshots,
      readOnly: this.readOnly,
      state: this.requestState,
      transaction: (fn, budgetMs) => this.transaction(fn, budgetMs),
      readTransaction: (fn) => this.readTransaction(fn),
      snapshot: (body, scope, hashes, known) => this.snapshot(body, scope, hashes, known),
      restore: (snapshot, units, snapshotCache) => this.restore(snapshot, units, snapshotCache),
      restoreEntries: (entries, units, measureBytes) =>
        this.restoreEntries(entries, units, measureBytes),
      restoreRequestPair: (row, measureForwardedBytes) =>
        this.restoreRequestPair(row, measureForwardedBytes),
      clearOverviewSnapshot: (invalidate) => this.clearOverviewSnapshot(invalidate),
      bumpOverviewRevision: () => {
        this.overviewRevision++;
      },
    };
    return this.cachedRequestContext;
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
    createRecordImpl(this.requestContext(), input, budgetMs);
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
    return replayPiRequestOutcomeImpl(this.requestContext(), input);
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
    return importPiRequestsImpl(this.requestContext(), inputs);
  }

  complete(id: string, completion: Completion, budgetMs?: number): void {
    completeRecordImpl(this.requestContext(), id, completion, budgetMs);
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

  private costContext(): StorageCostContext {
    this.cachedCostContext ??= {
      db: this.db,
      content: this.content,
      hasPiProvider: this.hasPiProvider,
      deferCostWrites: this.deferCostWrites,
      state: this.costState,
      home: () => this.home(),
      transaction: (fn, budgetMs) => this.transaction(fn, budgetMs),
      list: (sessionIds, persist, limit, excludeCapturedTrash, includeTrashRecords) =>
        this.list(sessionIds, persist, limit, excludeCapturedTrash, includeTrashRecords),
      getOverviewRevision: () => this.overviewRevision,
      bumpOverviewRevision: () => {
        this.overviewRevision++;
      },
      getPiHistoryBackfill: () => this.piHistoryBackfill,
    };
    return this.cachedCostContext;
  }

  commitPiHistoryBackfill(backfill: PiHistoryBackfill): void {
    commitPiHistoryBackfillImpl(this.costContext(), backfill);
  }

  /** Keep the first frozen cost and skip entries removed by a concurrent prune. */
  private commitPiCostBackfill(costs: PiCostBackfill[]): boolean {
    return commitPiCostBackfillImpl(this.costContext(), costs);
  }

  private get deferCostWrites(): boolean {
    return this.readOnly || this.homeWorker;
  }

  /** Atomically keep the first successful estimate, even after price catalog updates. */
  saveRequestCost(id: string, snapshot: CostSnapshot): CostSnapshot {
    return saveRequestCostImpl(this.costContext(), id, snapshot);
  }

  /** The content hash distinguishes entries rewritten with the same pi entry ID. */
  savePiCost(
    sourceId: string,
    entryId: string,
    contentHash: string,
    snapshot: CostSnapshot,
  ): CostSnapshot {
    return savePiCostImpl(this.costContext(), sourceId, entryId, contentHash, snapshot);
  }

  list(
    sessionIds?: string[],
    persist = false,
    limit?: number,
    excludeCapturedTrash = false,
    includeTrashRecords = false,
  ) {
    return listRecordsImpl(
      this.requestContext(),
      sessionIds,
      persist,
      limit,
      excludeCapturedTrash,
      includeTrashRecords,
    );
  }

  auditBranchId(sessionId: string, info: AuditInfo, createdAt: string): string {
    return auditBranchIdImpl(this.requestContext(), sessionId, info, createdAt);
  }

  backfillAudit(): number {
    return backfillAuditImpl(this.requestContext());
  }

  previousRecordId(id: string): string | undefined {
    return previousRecordIdImpl(this.requestContext(), id);
  }

  comparePreviousRequest(id: string) {
    return comparePreviousRequestImpl(this.requestContext(), id);
  }

  compareRequests(
    beforeId: string,
    afterId: string,
    version: 'original' | 'forwarded' = 'original',
  ) {
    return compareRequestsImpl(this.requestContext(), beforeId, afterId, version);
  }

  get(id: string) {
    return getRecordImpl(this.requestContext(), id);
  }

  /** Like get(), but skips the inflated raw response that only the raw view needs. */
  getDetail(id: string) {
    return getRecordDetailImpl(this.requestContext(), id);
  }

  /** Status only: detail caching needs the stored state without loading the record. */
  recordStatus(id: string): string | undefined {
    return recordStatusImpl(this.requestContext(), id);
  }

  delete(id: string): boolean {
    return deleteRecordImpl(this.requestContext(), id);
  }

  /** Count the same selection as pruneRecords without opening a writable database. */
  static previewPrune(path: string, policy: PrunePolicy): PruneResult {
    assertNoPendingMigration(path);
    using db = new DatabaseSync(path, { readOnly: true });
    assertCurrentStorageSchema(db);
    db.exec('BEGIN');
    const { sql, value } = pruneSelection(policy);
    const row = db.prepare(`SELECT count(*) AS n FROM (${sql})`).get(value);
    return pruneResult(db, Number(row?.n ?? 0));
  }

  /** Delete only finished records and invalidate the affected cost snapshots. */
  pruneRecords(policy: PrunePolicy): PruneResult {
    return pruneRecordsImpl(this.requestContext(), policy);
  }

  private releaseRecordBodies(records: readonly RecordBodies[]): void {
    releaseRecordBodiesImpl(this.requestContext(), records);
  }

  private collectGarbage(): void {
    this.requestState.piUnitIds.clear();
    const units = this.snapshots.collect();
    this.db
      .prepare(
        'DELETE FROM units WHERE id IN (SELECT value FROM json_each(?)) AND NOT EXISTS(SELECT 1 FROM refs WHERE refs.unit_id=units.id)',
      )
      .run(JSON.stringify(units));
    this.content.collect();
  }

  private cachedPiContext: StoragePiContext | undefined;

  private piContext(): StoragePiContext {
    this.cachedPiContext ??= {
      db: this.db,
      content: this.content,
      readOnly: this.readOnly,
      deferCostWrites: this.deferCostWrites,
      costState: this.costState,
      transaction: (fn, budgetMs) => this.transaction(fn, budgetMs),
      readTransaction: (fn) => this.readTransaction(fn),
      clearOverviewSnapshot: (invalidate) => this.clearOverviewSnapshot(invalidate),
      bumpOverviewRevision: () => {
        this.overviewRevision++;
      },
      collectGarbage: () => this.collectGarbage(),
      list: (sessionIds, persist, limit) => this.list(sessionIds, persist, limit),
      listPiCostEntries: (sourceId, after, limit) => this.listPiCostEntries(sourceId, after, limit),
      listPiCostRecords: (sourceId, preparedRows, preparedOnly) =>
        this.listPiCostRecords(sourceId, preparedRows, preparedOnly),
      commitPiCostBackfill: (costs) => this.commitPiCostBackfill(costs),
      getPiHistoryBackfill: () => this.piHistoryBackfill,
    };
    return this.cachedPiContext;
  }

  putPiPayload(key: string, body: string, at: number, budgetMs?: number): void {
    putPiPayloadImpl(this.piContext(), key, body, at, budgetMs);
  }

  readPiPayload(key: string): string | undefined {
    return readPiPayloadImpl(this.piContext(), key);
  }

  listPiPayloads(): { key: string; at: number }[] {
    return listPiPayloadsImpl(this.piContext());
  }

  deletePiPayloads(entries: readonly { key: string; at: number }[]): void {
    deletePiPayloadsImpl(this.piContext(), entries);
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
    return bindPiRootImpl(this.piContext(), path, identity, commit);
  }

  putPiSource(source: PiSource): void {
    putPiSourceImpl(this.piContext(), source);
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

  private cachedHomeContext: StorageHomeContext | undefined;

  private homeContext(): StorageHomeContext {
    this.cachedHomeContext ??= {
      db: this.db,
      content: this.content,
      homeWorker: this.homeWorker,
      hasPiProvider: this.hasPiProvider,
      deferCostWrites: this.deferCostWrites,
      home: () => this.home(),
      transaction: (fn, budgetMs) => this.transaction(fn, budgetMs),
      readTransaction: (fn) => this.readTransaction(fn),
      clearOverviewSnapshot: (invalidate) => this.clearOverviewSnapshot(invalidate),
      bumpOverviewRevision: () => {
        this.overviewRevision++;
      },
      releaseRecordBodies: (records) => this.releaseRecordBodies(records),
      snapshotSessionCostTotal: (key, sessionId, sourceId, isConflictRow) =>
        this.snapshotSessionCostTotal(key, sessionId, sourceId, isConflictRow),
      snapshotSessionRecordsCostTotal: (sessionId, sourceId, recordIds, providedHistory) =>
        this.snapshotSessionRecordsCostTotal(sessionId, sourceId, recordIds, providedHistory),
      sourceHistoryCoverage: (sourceId) => sourceHistoryCoverageImpl(this.costContext(), sourceId),
      listPiCostRecords: (sourceId) => listPiCostRecordsImpl(this.costContext(), sourceId),
      list: (sessionIds, persist, limit, excludeCapturedTrash, includeTrashRecords) =>
        this.list(sessionIds, persist, limit, excludeCapturedTrash, includeTrashRecords),
      listPiSources: (filter) => this.listPiSources(filter),
      restore: (snapshot) => this.restore(snapshot),
    };
    return this.cachedHomeContext;
  }

  resolveHomeDeletePiSources(input: HomeSessionDeleteInput): HomeDeletePiSourceCandidate[] {
    return resolveHomeDeletePiSourcesImpl(this.homeContext(), input);
  }

  resolveHomeDeleteAgentSources(input: HomeSessionDeleteInput): HomeDeleteAgentSourceCandidate[] {
    return resolveHomeDeleteAgentSourcesImpl(this.homeContext(), input);
  }

  resolveHomeDeleteDshSources(input: HomeSessionDeleteInput): HomeDeleteDshSourceCandidate[] {
    return resolveHomeDeleteDshSourcesImpl(this.homeContext(), input);
  }

  deleteHomeSessions(
    input: HomeSessionDeleteInput,
    options?: DeleteHomeSessionsOptions,
  ): {
    deleted: string[];
    purged: Array<{ sessionId: string; sourceId: string; path: string }>;
    blocked: string[];
  } {
    return deleteHomeSessionsImpl(this.homeContext(), input, options);
  }

  getTrashedSession(lookup: {
    key?: string;
    sessionId?: string;
    sourceId?: string | null;
  }): TrashedSessionRecord | undefined {
    return getTrashedSessionImpl(this.homeContext(), lookup);
  }

  listTrashedSessions(input: HomeSessionDeleteInput): TrashedSessionRecord[] {
    return listTrashedSessionsImpl(this.homeContext(), input);
  }

  restoreTrashedSession(key: string, currentIdentity?: string): boolean {
    return restoreTrashedSessionImpl(this.homeContext(), key, currentIdentity);
  }

  purgeTrashedSessions(input: HomeSessionDeleteInput): {
    purged: string[];
    blocked: string[];
    activeBlocked: string[];
    archivedFiles: string[];
    dshArchivedFiles: string[];
    agentArchivedFiles: Array<{ agent: KnownAgentId; archiveName: string }>;
  } {
    return purgeTrashedSessionsImpl(this.homeContext(), input);
  }

  listExpiredTrashedSessions(
    nowIso = new Date().toISOString(),
    limit = 50,
    after?: { expiresAt: string; key: string } | null,
  ): TrashedSessionRecord[] {
    return listExpiredTrashedSessionsImpl(this.homeContext(), nowIso, limit, after);
  }

  getDeferredPurgeGuard(input: {
    agent: KnownAgentId;
    sessionId: string;
    sourceId?: string | null;
    artifact?: DeferredPurgeArtifact | null;
  }): DeferredPurgeGuard {
    return getDeferredPurgeGuardImpl(this.homeContext(), input);
  }

  purgeExpiredTrash(
    nowIso = new Date().toISOString(),
    limit = 50,
    skipKeys: readonly string[] = [],
    onlyKeys?: readonly string[],
  ): {
    purged: number;
    remaining: number;
    archivedFiles: string[];
    dshArchivedFiles: string[];
    agentArchivedFiles: Array<{ agent: KnownAgentId; archiveName: string }>;
  } {
    return purgeExpiredTrashImpl(this.homeContext(), nowIso, limit, skipKeys, onlyKeys);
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
    quickFilter: HomeSessionQuickFilter = '',
    agent: HomeSessionAgentFilter = '',
    env: HomeSessionEnvFilter = '',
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
      quickFilter,
      agent,
      env,
    );
    if (!this.readOnly) {
      const pendingTitles = [
        ...result.rows
          .filter((row) => row.titleNeedsContext && !row.titleResolved)
          .map((row) => row.sessionId),
        ...('unresolvedTitleSessions' in result && Array.isArray(result.unresolvedTitleSessions)
          ? result.unresolvedTitleSessions
          : []),
      ];
      if (pendingTitles.length > 0) this.requestHomeTitles(pendingTitles);
      if ('unresolvedTitleSessions' in result) {
        const { unresolvedTitleSessions: _ignored, ...publicResult } = result;
        return publicResult;
      }
    }
    return result;
  }

  sessionRecordPage(session: string, limit = 100, since?: string) {
    return sessionRecordPageImpl(this.homeContext(), session, limit, since);
  }

  private buildHomeRows(session: string, resolveTitle: boolean): HomeSessionRow[] {
    return buildHomeRowsImpl(this.homeContext(), session, resolveTitle);
  }

  homeSessionPage(
    page: number,
    limit: number,
    sort: HomeSessionSort = 'updated',
    direction: HomeSortDirection = 'desc',
  ) {
    return homeSessionPageImpl(this.homeContext(), page, limit, sort, direction);
  }

  capturedPiSessions(): string[] {
    return capturedPiSessionsImpl(this.piContext());
  }

  /** One background batch; original Pi files and shared request objects remain untouched. */
  purgeCapturedPiHistory(limit = 256, sourceId?: string): number {
    return purgeCapturedPiHistoryImpl(this.piContext(), limit, sourceId);
  }

  // 扫描只需要来源身份，避免读取和汇总全部历史消息。
  listPiSourceRefs() {
    return listPiSourceRefsImpl(this.piContext());
  }

  piSourcePage(
    after: string | undefined,
    sessionId?: string,
  ): { rows: PiSourceRef[]; next: string | null } {
    return piSourcePageImpl(this.piContext(), after, sessionId);
  }

  listPiSources(filter?: string | string[]): Array<Record<string, unknown>> {
    return listPiSourcesImpl(this.piContext(), filter);
  }

  /** One lightweight source row, so a detail request does not need a full source scan. */
  getPiSourceRef(sourceId: string) {
    return getPiSourceRefImpl(this.piContext(), sourceId);
  }

  beginPiGeneration(sourceId: string): number {
    return beginPiGenerationImpl(this.piContext(), sourceId);
  }

  getPiProgress(sourceId: string, generation: number) {
    return getPiProgressImpl(this.piContext(), sourceId, generation);
  }

  getPiCheckpoint(sourceId: string, generation: number): PiCheckpoint | undefined {
    return getPiCheckpointImpl(this.piContext(), sourceId, generation);
  }

  listPiGenerations(sourceId: string): PiGeneration[] {
    return listPiGenerationsImpl(this.piContext(), sourceId);
  }

  savePiVerifiedFile(
    sourceId: string,
    generation: number,
    hash: string,
    verifiedFile: unknown,
  ): void {
    savePiVerifiedFileImpl(this.piContext(), sourceId, generation, hash, verifiedFile);
  }

  commitPiBatch(batch: PiBatch): void {
    commitPiBatchImpl(this.piContext(), batch);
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
    return copyPiGenerationBatchImpl(
      this.piContext(),
      sourceId,
      fromGeneration,
      generation,
      expectedOffset,
      limit,
      checkpoint,
    );
  }

  /** Create a staging generation that only appends to an existing active prefix. */
  stagePiAppend(
    sourceId: string,
    baseGeneration: number,
    baseOffset: number,
    baseHash: string,
  ): number {
    return stagePiAppendImpl(this.piContext(), sourceId, baseGeneration, baseOffset, baseHash);
  }

  mergePiGeneration(merge: PiMerge): void {
    mergePiGenerationImpl(this.piContext(), merge);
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
    activatePiGenerationImpl(this.piContext(), sourceId, generation, proof);
  }

  /** Remove one bounded batch from an obsolete generation after a successful activation. */
  prunePiGenerations(sourceId: string, limit: number): boolean {
    return prunePiGenerationsImpl(this.piContext(), sourceId, limit);
  }

  discardPiGeneration(sourceId: string, generation: number): void {
    discardPiGenerationImpl(this.piContext(), sourceId, generation);
  }

  piHistoryRevision(sourceId: string): string {
    return piHistoryRevisionImpl(this.piContext(), sourceId);
  }

  listPiEntryPreview(sourceId: string) {
    return listPiEntryPreviewImpl(this.piContext(), sourceId);
  }

  private listPiCostEntries(sourceId: string, after = -1, limit = -1): PiCostEntry[] {
    return listPiCostEntriesImpl(this.costContext(), sourceId, after, limit);
  }

  /** Full entries of the active generation, decoding each compressed body once. */
  listPiEntries(sourceId: string, after = -1, limit = -1): PiEntryRow[] {
    return listPiEntriesImpl(this.piContext(), sourceId, after, limit);
  }

  listPiEntriesBatch(
    sourceId: string,
    after = -1,
    maxRows = 32,
    maxBytes = 1024 * 1024,
    expectedRevision?: string,
  ): PiEntryBatch {
    return listPiEntriesBatchImpl(
      this.piContext(),
      sourceId,
      after,
      maxRows,
      maxBytes,
      expectedRevision,
    );
  }

  /** Compact, durable index of the latest history branch for cost reconciliation. */
  listPiCostRecords(sourceId: string, preparedRows?: PiCostEntry[], preparedOnly = false) {
    return listPiCostRecordsImpl(this.costContext(), sourceId, preparedRows, preparedOnly);
  }

  sessionCostPreparation() {
    return sessionCostPreparationImpl(this.costContext());
  }

  cancelCostBatch(token: string): void {
    this.costState.costBatches.delete(token);
  }

  prepareSessionCostBatch(
    token: string,
    sourceId: string,
    identity: boolean,
    sliceMs = 0,
  ): boolean {
    return prepareSessionCostBatchImpl(this.costContext(), token, sourceId, identity, sliceMs);
  }

  prepareSessionCostSource(
    sourceId: string,
    identity: boolean,
    preparedRows?: PiCostEntry[],
  ): void {
    prepareSessionCostSourceImpl(this.costContext(), sourceId, identity, preparedRows);
  }

  private clearOverviewSnapshot(invalidate = true): void {
    clearOverviewSnapshotImpl(this.costContext(), invalidate);
  }

  lastSessionCostTotals(): SessionCostTotal[] | null {
    return lastSessionCostTotalsImpl(this.costContext());
  }

  homeOverviewSnapshot(cwd?: string, agent?: string) {
    return homeOverviewSnapshotImpl(this.costContext(), cwd, agent);
  }

  listPreparedSessionCostTotals(): SessionCostTotal[] | null {
    return listPreparedSessionCostTotalsImpl(this.costContext());
  }

  cancelTotalsBatch(token: string): void {
    this.costState.totalsBatches.delete(token);
  }

  nextTotalsBatch(
    token: string,
    sliceMs = 0,
  ): { done: boolean; result?: SessionCostTotal[] | null } {
    return nextTotalsBatchImpl(this.costContext(), token, sliceMs);
  }

  /** Persist each session total against its active history and captured request summaries. */
  listSessionCostTotals(): SessionCostTotal[] {
    return listSessionCostTotalsImpl(this.costContext());
  }

  private snapshotSessionCostTotal(
    key: string,
    sessionId: string,
    sourceId: string | null,
    isConflictRow: boolean,
  ): SessionCostTotal {
    return snapshotSessionCostTotalImpl(
      this.costContext(),
      key,
      sessionId,
      sourceId,
      isConflictRow,
    );
  }

  private snapshotSessionRecordsCostTotal(
    sessionId: string,
    sourceId: string | null,
    recordIds: ReadonlySet<string>,
    providedHistory?: Array<Record<string, unknown>>,
  ): SessionCostTotal {
    return snapshotSessionRecordsCostTotalImpl(
      this.costContext(),
      sessionId,
      sourceId,
      recordIds,
      providedHistory,
    );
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
    hidePiSessionImpl(this.piContext(), sessionId, baseline);
  }

  listHiddenPiSessions() {
    return listHiddenPiSessionsImpl(this.piContext());
  }

  restorePiSession(sessionId: string): boolean {
    return restorePiSessionImpl(this.piContext(), sessionId);
  }

  restorePiSessionForActivity(
    sessionId: string,
    sourceId: string,
    generation: number,
    identity: string,
    offset: number,
  ): boolean {
    return restorePiSessionForActivityImpl(
      this.piContext(),
      sessionId,
      sourceId,
      generation,
      identity,
      offset,
    );
  }

  piCleanupRevision(sessionId: string): string {
    return piCleanupRevisionImpl(this.piContext(), sessionId);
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
    return cleanupMissingPiSourceImpl(this.piContext(), sourceId, identity, generation, proof);
  }

  /** Only after a fresh discovery and draining work submitted before cleanup. */
  rebindCleanedPiSource(sourceId: string, identity: string): boolean {
    return rebindCleanedPiSourceImpl(this.piContext(), sourceId, identity);
  }

  setPiSyncState(state: PiSyncState): void {
    setPiSyncStateImpl(this.piContext(), state);
  }

  getPiSyncState(): PiSyncState | undefined {
    return getPiSyncStateImpl(this.piContext());
  }

  listDshSources(options?: {
    includeCleaned?: boolean;
    sessionIds?: readonly string[];
  }): DshSourceRow[] {
    return listDshSourcesImpl(this.db, options);
  }

  upsertDshSource(input: UpsertDshSourceInput): 'ready' | 'skipped-cleaned' {
    return upsertDshSourceImpl(this.requestContext(), input);
  }

  importDshRequests(
    inputs: readonly DshRequestImport[],
  ): Array<'imported' | 'unchanged' | 'captured'> {
    return importDshRequestsImpl(this.requestContext(), inputs);
  }

  markDshSourcesMissing(seenSourceIds: readonly string[], scannedRoots: readonly string[]): number {
    return markDshSourcesMissingImpl(this.requestContext(), seenSourceIds, scannedRoots);
  }

  allowCleanedDshSession(sessionId: string): void {
    allowCleanedDshSessionImpl(this.requestContext(), sessionId);
  }

  getDshSyncState(): DshSyncState {
    return getDshSyncStateImpl(this.db);
  }

  setDshSyncState(state: DshSyncState): void {
    setDshSyncStateImpl(this.db, state, (fn) => this.transaction(fn));
  }

  listAgentSources(options?: {
    agent?: KnownAgentId;
    includeCleaned?: boolean;
    sessionIds?: readonly string[];
  }): AgentSourceRow[] {
    return listAgentSourcesImpl(this.db, options);
  }

  upsertAgentSource(input: UpsertAgentSourceInput): 'ready' | 'skipped-cleaned' {
    return upsertAgentSourceImpl(this.requestContext(), input);
  }

  importAgentRequests(inputs: readonly CanonicalTurn[]): AgentImportOutcome[] {
    return importAgentRequestsImpl(this.requestContext(), inputs);
  }

  pruneStaleAntigravityProjection(input: AntigravityProjectionPruneInput): number {
    return pruneStaleAntigravityProjectionImpl(this.requestContext(), input);
  }

  markAgentSourcesMissing(
    agent: KnownAgentId,
    seenSourceIds: readonly string[],
    scannedRoots: readonly string[],
  ): number {
    return markAgentSourcesMissingImpl(this.requestContext(), agent, seenSourceIds, scannedRoots);
  }

  allowCleanedAgentSession(agent: KnownAgentId, sessionId: string): void {
    allowCleanedAgentSessionImpl(this.requestContext(), agent, sessionId);
  }

  getAgentSyncState(agent: KnownAgentId): AgentSyncState {
    return getAgentSyncStateImpl(this.db, agent);
  }

  setAgentSyncState(agent: KnownAgentId, state: AgentSyncState): void {
    setAgentSyncStateImpl(this.db, agent, state, (fn) => this.transaction(fn));
  }

  /** Report the journaling state without touching the database. */
  maintenance(): StorageMaintenance {
    const journalMode = String(this.db.prepare('PRAGMA journal_mode').get()?.journal_mode);
    const synchronous = Number(this.db.prepare('PRAGMA synchronous').get()?.synchronous);
    const pageCount = Number(this.db.prepare('PRAGMA page_count').get()?.page_count);
    const pageSize = Number(this.db.prepare('PRAGMA page_size').get()?.page_size);
    const freelistCount = Number(
      this.db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0,
    );
    const autoVacuum = Number(this.db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum ?? 0);
    return {
      sampledAt: new Date().toISOString(),
      journalMode,
      synchronous,
      walBytes: this.walBytes(),
      pageCount,
      pageSize,
      freelistCount,
      autoVacuum,
      checkpoint: this.lastCheckpoint,
    };
  }

  /** Execute one tiny, non-blocking lossless online compaction slice. */
  compactStep(options?: CompactStepOptions): CompactStepResult {
    return compactStorageStep(this.db, options);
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

  private readPersistedPiModelPrices(): DynamicPriceCatalog | null {
    const hasSettings = Boolean(
      this.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='loom_settings'")
        .get(),
    );
    if (!hasSettings) return null;
    const row = this.db
      .prepare('SELECT value FROM loom_settings WHERE key = ?')
      .get('pi_model_prices') as { value?: unknown } | undefined;
    if (typeof row?.value !== 'string') return null;
    try {
      const parsed = JSON.parse(row.value) as Partial<DynamicPriceCatalog>;
      if (
        typeof parsed?.revision === 'string' &&
        parsed.revision &&
        parsed.providers &&
        typeof parsed.providers === 'object'
      ) {
        return {
          revision: parsed.revision,
          ...(typeof parsed.updatedAt === 'string' ? { updatedAt: parsed.updatedAt } : {}),
          providers: parsed.providers,
        };
      }
    } catch {
      // Ignore corrupt persisted price cache and fall back to built-in prices.json.
    }
    return null;
  }

  getPiModelPrices(): DynamicPriceCatalog | null {
    return this.readPersistedPiModelPrices() ?? getDynamicPriceCatalog();
  }

  applyPiModelPrices(catalog: DynamicPriceCatalog | null): boolean {
    return setDynamicPriceCatalog(catalog);
  }

  setPiModelPrices(catalog: DynamicPriceCatalog | null): {
    changed: boolean;
    revision: string | null;
  } {
    const previous = this.readPersistedPiModelPrices();
    const prevRev = previous?.revision ?? null;
    const nextRev = catalog?.revision ?? null;
    const changed = prevRev !== nextRev;
    if (!changed) {
      setDynamicPriceCatalog(catalog);
      return { changed: false, revision: nextRev };
    }
    const now = new Date().toISOString();
    this.transaction(() => {
      if (catalog) {
        this.db
          .prepare(
            `INSERT INTO loom_settings (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .run('pi_model_prices', JSON.stringify(catalog), now);
      } else {
        this.db.prepare('DELETE FROM loom_settings WHERE key = ?').run('pi_model_prices');
      }
      setDynamicPriceCatalog(catalog);
      this.db.exec('DELETE FROM pi_cost_views; DELETE FROM session_cost_totals;');
      this.clearOverviewSnapshot(true);
      this.home().invalidateAll();
    });
    this.overviewRevision++;
    return { changed: true, revision: nextRev };
  }

  getLoomSettings() {
    return getLoomSettingsImpl(this.db);
  }

  updateLoomSettings(patch: unknown) {
    return this.transaction(() => updateLoomSettingsImpl(this.db, patch));
  }

  getSessionContextEdit(sessionId: string) {
    return getSessionContextEditImpl(this.db, sessionId);
  }

  saveSessionContextEditDraft(sessionId: string, plan: unknown, options?: { autoApply?: boolean }) {
    return this.transaction(() =>
      saveSessionContextEditDraftImpl(this.db, sessionId, plan, options),
    );
  }

  applySessionContextEdit(
    sessionId: string,
    options?: Parameters<typeof applySessionContextEditImpl>[2],
  ) {
    return this.transaction(() => applySessionContextEditImpl(this.db, sessionId, options));
  }

  setSessionContextEditEnabled(sessionId: string, enabled: boolean) {
    return this.transaction(() => setSessionContextEditEnabledImpl(this.db, sessionId, enabled));
  }

  resetSessionContextEditDraft(sessionId: string, target: 'active' | 'empty') {
    return this.transaction(() => resetSessionContextEditDraftImpl(this.db, sessionId, target));
  }

  listContextPresets() {
    return listContextPresetsImpl(this.db);
  }

  getActiveContextEditForProxy(sessionId: string) {
    return getActiveContextEditForProxyImpl(this.db, sessionId);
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
