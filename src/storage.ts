import { chmodSync, closeSync, existsSync, openSync, statSync } from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { type AuditInfo, auditFingerprint, auditInfo, auditSessionId } from './audit-turns.ts';
import { costCacheVersion, snapshotCapturedReply } from './cost.ts';
import {
  HomeIndex,
  type HomeSessionDeleteKind,
  type HomeSessionRow,
  type HomeSessionView,
} from './home-index.ts';
import {
  canonicalPiMessage,
  type PiRequestImport,
  recordedUsage,
  samePiRecordedReply,
} from './pi-reconstructed.ts';
import { isPiCapture, type PiReplayRecord, validPiRequestId } from './pi-request-journal.ts';
import { requestContext } from './protocol.ts';
import { compareContextText, compareRequestText, type RequestTextChange } from './request-diff.ts';
import { firstUserTitle } from './session-title.ts';
import { jsonHash, projectRecordResponse } from './storage-codec.ts';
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
} from './storage-costs.ts';
import { type ComparisonEntry, compareManifests } from './storage-diff.ts';
import { isTransientStorageError } from './storage-errors.ts';
import {
  buildHomeRows as buildHomeRowsImpl,
  deleteHomeSessions as deleteHomeSessionsImpl,
  getTrashedSession as getTrashedSessionImpl,
  homeSessionPage as homeSessionPageImpl,
  purgeExpiredTrash as purgeExpiredTrashImpl,
  purgeTrashedSessions as purgeTrashedSessionsImpl,
  restoreTrashedSession as restoreTrashedSessionImpl,
  type StorageHomeContext,
  sessionRecordPage as sessionRecordPageImpl,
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
  completePiReply,
  completePiReplySql,
  defaultBusyTimeoutMs,
  type HomeSessionSort,
  type HomeSortDirection,
  initBusyTimeoutMs,
  object,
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
  CheckpointState,
  Completion,
  CostSnapshot,
  CreateRecord,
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
  VerifiedPiRoot,
};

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

  private costContext(): StorageCostContext {
    this.cachedCostContext ??= {
      db: this.db,
      content: this.content,
      hasPiProvider: this.hasPiProvider,
      deferCostWrites: this.deferCostWrites,
      state: this.costState,
      home: () => this.home(),
      transaction: (fn, budgetMs) => this.transaction(fn, budgetMs),
      list: (sessionIds, persist, limit) => this.list(sessionIds, persist, limit),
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
      list: (sessionIds, persist, limit) => this.list(sessionIds, persist, limit),
      listPiSources: (filter) => this.listPiSources(filter),
      restore: (snapshot) => this.restore(snapshot),
    };
    return this.cachedHomeContext;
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
    return deleteHomeSessionsImpl(this.homeContext(), input);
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
    return getTrashedSessionImpl(this.homeContext(), lookup);
  }

  restoreTrashedSession(key: string, currentIdentity?: string): boolean {
    return restoreTrashedSessionImpl(this.homeContext(), key, currentIdentity);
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
    return purgeTrashedSessionsImpl(this.homeContext(), input);
  }

  purgeExpiredTrash(
    nowIso = new Date().toISOString(),
    limit = 50,
  ): { purged: number; remaining: number } {
    return purgeExpiredTrashImpl(this.homeContext(), nowIso, limit);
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

  homeOverviewSnapshot() {
    return homeOverviewSnapshotImpl(this.costContext());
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
