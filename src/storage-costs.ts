import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isKnownAgentId, parseAgentId } from './agent-registry.ts';
import { reconcileClonedHistorySteps } from './clone-usage.ts';
import { snapshotPiReply } from './cost.ts';
import {
  type CostRecord,
  type ModelUsage,
  modelUsageByDay,
  reconcileSessionRecords,
  sumUsage,
} from './cost-summary.ts';
import {
  type HomeIndex,
  type HomeSessionAgentKind,
  type HomeSessionRow,
  homeRowAgent,
  noWorkspaceFilter,
} from './home-index.ts';
import { extractPiEntryProvider, projectedPiMessage } from './pi-entry-projection.ts';
import { agentSourceCostRecords, listAgentSources } from './storage-agents.ts';
import type { ContentStore } from './storage-content.ts';
import { capturedTrashRecordIds } from './storage-requests.ts';
import {
  type CostSnapshot,
  costCaptureBatch,
  getPiCostViewVersion,
  getSessionTotalsVersion,
  type PiCostBackfill,
  type PiCostEntry,
  type PiHistoryBackfill,
  type RecordSummary,
  type SessionCostTotal,
} from './storage-types.ts';

export type StorageCostState = {
  totalsBatches: Map<
    string,
    {
      sources: string;
      revision: number;
      homeRevision: string;
      iterator: Generator<void, SessionCostTotal[], void>;
    }
  >;
  costBatches: Map<
    string,
    {
      sourceId: string;
      identity: boolean;
      generation: unknown;
      offset: unknown;
      after: number;
      rows: PiCostEntry[];
    }
  >;
  cloneIdentities: Map<
    string,
    {
      generation: unknown;
      offset: unknown;
      sessionRevision?: string;
      records: { id: string; contentHash: string; responseId?: string }[];
    }
  >;
};

export function createStorageCostState(): StorageCostState {
  return {
    totalsBatches: new Map(),
    costBatches: new Map(),
    cloneIdentities: new Map(),
  };
}

export type StorageCostContext = {
  db: DatabaseSync;
  content: ContentStore;
  hasPiProvider: boolean;
  deferCostWrites: boolean;
  state: StorageCostState;
  home(): HomeIndex;
  transaction<T>(fn: () => T, budgetMs?: number): T;
  list(
    sessionIds?: string[],
    persist?: boolean,
    limit?: number,
    excludeCapturedTrash?: boolean,
    includeTrashRecords?: boolean,
  ): RecordSummary[];
  getOverviewRevision(): number;
  bumpOverviewRevision(): void;
  getPiHistoryBackfill(): PiHistoryBackfill | undefined;
};

export function commitPiHistoryBackfill(
  ctx: StorageCostContext,
  backfill: PiHistoryBackfill,
): void {
  ctx.transaction(() => {
    const unchanged = commitPiCostBackfill(ctx, backfill.costs);
    if (!unchanged) return;
    if (backfill.providers?.length && ctx.hasPiProvider) {
      const update = ctx.db.prepare(
        'UPDATE pi_entries SET provider = ? WHERE source_id = ? AND generation = ? AND id = ? AND provider IS NULL',
      );
      for (const { sourceId, generation, id, provider } of backfill.providers)
        update.run(provider, sourceId, generation, id);
    }
    if (backfill.views.length) {
      // Do not publish a view for a generation that moved while the read was running.
      const write = ctx.db.prepare(`INSERT INTO pi_cost_views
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
        write.run(getPiCostViewVersion(), records, sourceId, generation, offset);
    }
    if (backfill.totals.length) {
      // Preserve a newer calculation if the cached fingerprint changed after the read.
      const write = ctx.db.prepare(`INSERT INTO session_cost_totals (scope,fingerprint,summary)
        VALUES (?,?,?) ON CONFLICT(scope) DO UPDATE SET fingerprint=excluded.fingerprint,
        summary=excluded.summary WHERE session_cost_totals.fingerprint IS ?`);
      for (const { scope, fingerprint, summary, previous } of backfill.totals)
        write.run(scope, fingerprint, summary, previous);
    }
  });
}

/** Keep the first frozen cost and skip entries removed by a concurrent prune. */
export function commitPiCostBackfill(ctx: StorageCostContext, costs: PiCostBackfill[]): boolean {
  if (!costs.length) return true;
  const insert = ctx.db.prepare(`INSERT OR IGNORE INTO pi_costs
    (source_id, entry_id, content_hash, snapshot) SELECT ?, ?, ?, ? WHERE EXISTS (
      SELECT 1 FROM pi_entries WHERE source_id = ? AND id = ? AND hash = ?
    )`);
  const get = ctx.db.prepare(`SELECT snapshot FROM pi_costs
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

function piCostWriter(ctx: StorageCostContext, sourceId: string) {
  if (ctx.deferCostWrites)
    return (id: string, hash: string, snapshot: CostSnapshot) => {
      ctx.getPiHistoryBackfill()?.costs.push({ sourceId, id, hash, snapshot });
    };
  const insert = ctx.db.prepare(
    'INSERT OR IGNORE INTO pi_costs (source_id, entry_id, content_hash, snapshot) VALUES (?, ?, ?, ?)',
  );
  return (id: string, hash: string, snapshot: CostSnapshot) => {
    insert.run(sourceId, id, hash, JSON.stringify(snapshot));
  };
}

/** Atomically keep the first successful estimate, even after price catalog updates. */
export function saveRequestCost(
  ctx: StorageCostContext,
  id: string,
  snapshot: CostSnapshot,
): CostSnapshot {
  const result = ctx.transaction(() => {
    ctx.db
      .prepare('INSERT OR IGNORE INTO request_costs (record_id, snapshot) VALUES (?, ?)')
      .run(id, JSON.stringify(snapshot));
    const row = ctx.db.prepare('SELECT snapshot FROM request_costs WHERE record_id = ?').get(id);
    if (!row) throw new Error('Failed to save request cost');
    return JSON.parse(String(row.snapshot)) as CostSnapshot;
  });
  ctx.bumpOverviewRevision();
  return result;
}

/** The content hash distinguishes entries rewritten with the same pi entry ID. */
export function savePiCost(
  ctx: StorageCostContext,
  sourceId: string,
  entryId: string,
  contentHash: string,
  snapshot: CostSnapshot,
): CostSnapshot {
  const result = ctx.transaction(() => {
    ctx.db
      .prepare(
        'INSERT OR IGNORE INTO pi_costs (source_id, entry_id, content_hash, snapshot) VALUES (?, ?, ?, ?)',
      )
      .run(sourceId, entryId, contentHash, JSON.stringify(snapshot));
    const source = ctx.db.prepare('SELECT session_id FROM pi_sources WHERE id = ?').get(sourceId);
    ctx.db.prepare('DELETE FROM pi_cost_views WHERE source_id = ?').run(sourceId);
    ctx.db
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
    const row = ctx.db
      .prepare(
        'SELECT snapshot FROM pi_costs WHERE source_id = ? AND entry_id = ? AND content_hash = ?',
      )
      .get(sourceId, entryId, contentHash);
    if (!row) throw new Error('Failed to save pi cost');
    return JSON.parse(String(row.snapshot)) as CostSnapshot;
  });
  ctx.bumpOverviewRevision();
  return result;
}

/**
 * Entries of the active generation as the cost and clone-identity queries need them: light
 * columns plus the `pi_costs` snapshot for the same content hash. Compressed bodies are never
 * opened, so a damaged body cannot break cost reporting or clone identity.
 */
export function listPiCostEntries(
  ctx: StorageCostContext,
  sourceId: string,
  after = -1,
  limit = -1,
): PiCostEntry[] {
  const providerColumn = ctx.hasPiProvider ? 'e.provider' : 'NULL';
  const rows = ctx.db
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
  const saveCost = piCostWriter(ctx, sourceId);
  const bodyOf = ctx.db.prepare(
    'SELECT body FROM pi_entry_bodies WHERE source_id = ? AND generation = ? AND id = ?',
  );
  const updateProvider =
    ctx.hasPiProvider && !ctx.deferCostWrites
      ? ctx.db.prepare(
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
            provider = extractPiEntryProvider(JSON.parse(ctx.content.read(Number(body.body))));
            if (updateProvider) updateProvider.run(provider, sourceId, generation, id);
            else if (ctx.hasPiProvider) {
              const backfill = ctx.getPiHistoryBackfill();
              if (backfill) {
                backfill.providers ??= [];
                backfill.providers.push({ sourceId, generation, id, provider });
              }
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
        if (!cost && message.role === 'assistant') {
          try {
            const body = bodyOf.get(sourceId, Number(row.generation), String(row.id));
            if (body && body.body != null) {
              const rawEntry = JSON.parse(ctx.content.read(Number(body.body))) as Record<
                string,
                unknown
              >;
              cost = snapshotPiReply(rawEntry.message, timestamp);
            }
          } catch {
            // A damaged body must not break cost listing; leave unpriced.
          }
        }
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
  return ctx.deferCostWrites ? mapRows() : ctx.transaction(mapRows);
}

/** Compact, durable index of the latest history branch for cost reconciliation. */
export function listPiCostRecords(
  ctx: StorageCostContext,
  sourceId: string,
  preparedRows?: PiCostEntry[],
  preparedOnly = false,
) {
  const source = ctx.db
    .prepare(`SELECT s.active_generation AS generation, g.offset
      FROM pi_sources s JOIN pi_generations g
      ON g.source_id = s.id AND g.generation = s.active_generation WHERE s.id = ?`)
    .get(sourceId);
  if (!source) throw new Error('Unknown pi source');
  const cached = ctx.db
    .prepare('SELECT generation, offset, version, records FROM pi_cost_views WHERE source_id = ?')
    .get(sourceId);
  if (
    cached &&
    cached.generation === source.generation &&
    cached.offset === source.offset &&
    cached.version === getPiCostViewVersion()
  )
    return JSON.parse(String(cached.records)) as Array<Record<string, unknown>>;
  if (preparedOnly) throw new Error('Pi cost preparation expired');
  const rows = preparedRows ?? listPiCostEntries(ctx, sourceId);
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
      cachedTokens = number(usage?.cacheRead),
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
            input !== undefined && cachedTokens !== undefined && write !== undefined
              ? input + cachedTokens + write
              : undefined,
          cached_tokens: cachedTokens,
          completion_tokens: number(usage?.output),
        },
      },
    ];
  });
  const encoded = JSON.stringify(records);
  if (ctx.deferCostWrites) {
    ctx.getPiHistoryBackfill()?.views.push({
      sourceId,
      generation: source.generation as number,
      offset: source.offset as number,
      records: encoded,
    });
  } else {
    ctx.db
      .prepare(`INSERT INTO pi_cost_views (source_id,generation,offset,version,records) VALUES (?,?,?,?,?)
        ON CONFLICT(source_id) DO UPDATE SET generation=excluded.generation,offset=excluded.offset,version=excluded.version,records=excluded.records`)
      .run(
        sourceId,
        source.generation as number,
        source.offset as number,
        getPiCostViewVersion(),
        encoded,
      );
  }
  return JSON.parse(encoded) as Array<Record<string, unknown>>;
}

export function piHistoryRecordKey(record: Record<string, unknown>): string {
  return JSON.stringify([record.id, record.contentHash]);
}

function cloneRecordIdentity(
  record: Record<string, unknown>,
): { id: string; contentHash: string } | null {
  if (typeof record.id === 'string' && typeof record.contentHash === 'string')
    return { id: record.id, contentHash: record.contentHash };
  const meta = record.piHistory;
  if (!meta || typeof meta !== 'object') return null;
  const { entryId, contentHash } = meta as Record<string, unknown>;
  if (typeof entryId !== 'string' || typeof contentHash !== 'string') return null;
  return { id: entryId, contentHash };
}

export function isArchivedPiHistoryRecord(
  summary: Record<string, unknown>,
  archivedHistory: ArchivedHistoryCoverage,
): boolean {
  const meta = summary.piHistory;
  if (!meta || typeof meta !== 'object') return false;
  const { sourceId, entryId, contentHash } = meta as Record<string, unknown>;
  if (
    typeof sourceId !== 'string' ||
    typeof entryId !== 'string' ||
    typeof contentHash !== 'string'
  )
    return false;
  const coverage = archivedHistory.get(sourceId);
  if (coverage === undefined) return false;
  if (coverage === null) return true;
  return coverage.has(JSON.stringify([entryId, contentHash]));
}

export type ArchivedHistoryCoverage = Map<string, Set<string> | null>;

// Coverage entries are stored as a JSON array. Legacy entries are piHistoryRecordKey values
// belonging to the row's primary source_id; multi-source entries are [sourceId, id, hash]
// (or [sourceId] for "all history") so one archived cost row can keep coverage for several
// sources without losing either source's history filter.
export function decodeArchivedHistoryCoverage(
  raw: unknown,
  primarySourceId: string | null,
): ArchivedHistoryCoverage {
  const coverage: ArchivedHistoryCoverage = new Map();
  if (raw === null || raw === undefined || raw === '') {
    if (primarySourceId) coverage.set(primarySourceId, null);
    return coverage;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    if (primarySourceId) coverage.set(primarySourceId, null);
    return coverage;
  }
  if (!Array.isArray(parsed)) {
    if (primarySourceId) coverage.set(primarySourceId, null);
    return coverage;
  }
  for (const entry of parsed) {
    if (typeof entry !== 'string') continue;
    let nested: unknown;
    try {
      nested = JSON.parse(entry);
    } catch {
      nested = undefined;
    }
    if (Array.isArray(nested) && nested.length === 3 && typeof nested[0] === 'string') {
      const sourceId = nested[0];
      const key = JSON.stringify([nested[1], nested[2]]);
      const existing = coverage.get(sourceId);
      if (existing === undefined) coverage.set(sourceId, new Set([key]));
      else if (existing !== null) existing.add(key);
    } else if (Array.isArray(nested) && nested.length === 1 && typeof nested[0] === 'string') {
      coverage.set(nested[0], null);
    } else if (primarySourceId) {
      const existing = coverage.get(primarySourceId);
      if (existing === undefined) coverage.set(primarySourceId, new Set([entry]));
      else if (existing !== null) existing.add(entry);
    }
  }
  if (primarySourceId && !coverage.has(primarySourceId)) coverage.set(primarySourceId, new Set());
  return coverage;
}

export function mergeArchivedHistoryCoverage(
  target: ArchivedHistoryCoverage,
  source: ArchivedHistoryCoverage,
): void {
  for (const [sourceId, coverage] of source) {
    if (!target.has(sourceId)) {
      target.set(sourceId, coverage === null ? null : new Set(coverage));
      continue;
    }
    const existing = target.get(sourceId);
    if (existing === null || coverage === null) target.set(sourceId, null);
    else if (existing && coverage) for (const key of coverage) existing.add(key);
  }
}

export function encodeArchivedHistoryCoverage(
  coverage: ArchivedHistoryCoverage,
  preferredPrimary: string | null,
  omitPrimary = false,
): { sourceId: string | null; coverage: string | null } {
  const sources = [...coverage.keys()].sort();
  const primary =
    preferredPrimary && coverage.has(preferredPrimary) ? preferredPrimary : (sources[0] ?? null);
  if (!primary) return { sourceId: null, coverage: null };
  if (!omitPrimary && sources.length === 1 && coverage.get(primary) === null) {
    return { sourceId: primary, coverage: null };
  }
  const entries: string[] = [];
  for (const sourceId of sources) {
    const keys = coverage.get(sourceId);
    if (keys === null) {
      entries.push(JSON.stringify([sourceId]));
      continue;
    }
    if (!keys) continue;
    for (const key of [...keys].sort()) {
      if (sourceId === primary && !omitPrimary) {
        entries.push(key);
        continue;
      }
      let nested: unknown;
      try {
        nested = JSON.parse(key);
      } catch {
        nested = undefined;
      }
      if (Array.isArray(nested) && nested.length === 2) {
        entries.push(JSON.stringify([sourceId, nested[0], nested[1]]));
      } else {
        entries.push(JSON.stringify([sourceId, key, null]));
      }
    }
  }
  return { sourceId: omitPrimary ? null : primary, coverage: JSON.stringify(entries) };
}

export function sourceHistoryCoverage(ctx: StorageCostContext, sourceId: string): string[] {
  const keys = new Set<string>();
  try {
    for (const record of listPiCostRecords(ctx, sourceId)) keys.add(piHistoryRecordKey(record));
  } catch {
    // Requests storage keeps imported Pi history in records instead of pi_entries.
  }
  try {
    const sourceRow = ctx.db
      .prepare('SELECT session_id FROM pi_sources WHERE id = ?')
      .get(sourceId) as { session_id?: unknown } | undefined;
    const sessionId =
      typeof sourceRow?.session_id === 'string' && sourceRow.session_id
        ? sourceRow.session_id
        : undefined;
    const rows = (
      sessionId
        ? ctx.db
            .prepare(
              `SELECT summary FROM records
                WHERE session_id = ? AND json_extract(summary, '$.piHistory.sourceId') = ?`,
            )
            .all(sessionId, sourceId)
        : ctx.db
            .prepare(
              `SELECT summary FROM records
                WHERE json_extract(summary, '$.piHistory.sourceId') = ?`,
            )
            .all(sourceId)
    ) as Array<{ summary?: unknown }>;
    for (const row of rows) {
      try {
        const summary = JSON.parse(String(row.summary)) as Record<string, unknown>;
        const meta = summary.piHistory;
        if (!meta || typeof meta !== 'object') continue;
        const { entryId, contentHash } = meta as Record<string, unknown>;
        if (typeof entryId !== 'string' || typeof contentHash !== 'string') continue;
        keys.add(piHistoryRecordKey({ id: entryId, contentHash }));
      } catch {
        // Ignore malformed record summaries.
      }
    }
  } catch {
    // Ignore databases without recoverable record summaries.
  }
  return [...keys];
}

function sessionCostSources(ctx: StorageCostContext) {
  return ctx.db
    .prepare(`SELECT s.id, s.session_id AS sessionId, s.active_generation AS generation,
      g.offset, s.path, json_extract(g.checkpoint, '$.header.parentSession') AS parentPath,
      EXISTS(SELECT 1 FROM pi_hidden h WHERE h.session_id = s.session_id) AS hidden
      FROM pi_sources s JOIN pi_generations g ON g.source_id=s.id AND g.generation=s.active_generation
      WHERE s.status <> 'cleaned' ORDER BY s.id`)
    .all();
}

function cloneParticipantSources(sources: ReturnType<typeof sessionCostSources>) {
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

function historyCoverageFingerprint(coverage: Set<string> | null | undefined): string {
  if (coverage === undefined) return '';
  if (coverage === null) return 'all';
  return createHash('sha256')
    .update(JSON.stringify([...coverage].sort()))
    .digest('hex');
}

function normalizeOptionalCwd(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeOptionalAgent(value: unknown): HomeSessionAgentKind | null {
  if (value === 'proxy') return 'proxy';
  return isKnownAgentId(value) ? value : null;
}

function agentFromRecordSummaryFields(
  client: unknown,
  source: unknown,
  piCapture: unknown,
): HomeSessionAgentKind | null {
  const parsedClient = parseAgentId(client);
  if (parsedClient) return parsedClient;
  if (typeof source === 'string') {
    const trimmed = source.trim();
    if (trimmed === 'pi-history' || trimmed === 'pi-offline') return 'pi';
    if (trimmed.endsWith('-history')) {
      const prefix = trimmed.slice(0, -'-history'.length);
      const parsedSource = parseAgentId(prefix);
      if (parsedSource) return parsedSource;
    }
  }
  if (typeof piCapture === 'string' && piCapture.trim()) return 'pi';
  return null;
}

function withOptionalScopeMeta(
  total: SessionCostTotal,
  cwd: string | null,
  agent?: HomeSessionAgentKind | null,
): SessionCostTotal {
  const normalizedCwd = normalizeOptionalCwd(cwd);
  const normalizedAgent = normalizeOptionalAgent(agent) ?? normalizeOptionalAgent(total.agent);
  const next: SessionCostTotal = normalizedCwd
    ? { ...total, cwd: normalizedCwd }
    : Object.hasOwn(total, 'cwd')
      ? (() => {
          const { cwd: _dropped, ...rest } = total;
          return rest;
        })()
      : { ...total };
  if (normalizedAgent) next.agent = normalizedAgent;
  return next;
}

type ScopeAgentMap = {
  resolve: (
    scope: string | null | undefined,
    sessionId?: string | null,
    sourceId?: string | null,
  ) => HomeSessionAgentKind;
};

function createLazyScopeAgentResolver(ctx: StorageCostContext): ScopeAgentMap {
  const byKey = new Map<string, HomeSessionAgentKind | null>();
  const bySource = new Map<string, HomeSessionAgentKind | null>();
  const bySession = new Map<string, HomeSessionAgentKind | null>();

  const hasHomeRows = hasStorageTable(ctx.db, 'home_session_rows');
  const hasTrash = hasStorageTable(ctx.db, 'session_trash');
  const hasPi = hasStorageTable(ctx.db, 'pi_sources');
  const hasAgent = hasStorageTable(ctx.db, 'agent_sources');
  const hasDsh = hasStorageTable(ctx.db, 'dsh_sources');
  const hasRecords = hasStorageTable(ctx.db, 'records');

  const homeByKey = hasHomeRows
    ? ctx.db.prepare('SELECT summary FROM home_session_rows WHERE key = ? LIMIT 1')
    : null;
  const homeBySource = hasHomeRows
    ? ctx.db.prepare('SELECT summary FROM home_session_rows WHERE source_id = ? LIMIT 1')
    : null;
  const homeBySession = hasHomeRows
    ? ctx.db.prepare('SELECT summary FROM home_session_rows WHERE session_id = ? LIMIT 1')
    : null;
  const trashByKey = hasTrash
    ? ctx.db.prepare('SELECT summary FROM session_trash WHERE key = ? LIMIT 1')
    : null;
  const trashBySource = hasTrash
    ? ctx.db.prepare('SELECT summary FROM session_trash WHERE source_id = ? LIMIT 1')
    : null;
  const trashBySession = hasTrash
    ? ctx.db.prepare('SELECT summary FROM session_trash WHERE session_id = ? LIMIT 1')
    : null;
  const agentBySource = hasAgent
    ? ctx.db.prepare("SELECT agent FROM agent_sources WHERE id = ? AND status <> 'cleaned' LIMIT 1")
    : null;
  const agentBySession = hasAgent
    ? ctx.db.prepare(
        "SELECT agent FROM agent_sources WHERE session_id = ? AND status <> 'cleaned' ORDER BY id LIMIT 1",
      )
    : null;
  const dshBySource = hasDsh
    ? ctx.db.prepare("SELECT 1 FROM dsh_sources WHERE id = ? AND status <> 'cleaned' LIMIT 1")
    : null;
  const dshBySession = hasDsh
    ? ctx.db.prepare(
        "SELECT 1 FROM dsh_sources WHERE session_id = ? AND status <> 'cleaned' LIMIT 1",
      )
    : null;
  const piBySource = hasPi
    ? ctx.db.prepare("SELECT 1 FROM pi_sources WHERE id = ? AND status <> 'cleaned' LIMIT 1")
    : null;
  const piBySession = hasPi
    ? ctx.db.prepare(
        "SELECT 1 FROM pi_sources WHERE session_id = ? AND status <> 'cleaned' LIMIT 1",
      )
    : null;
  const recordBySession = hasRecords
    ? ctx.db.prepare(
        `SELECT
          json_extract(summary, '$.client') AS client,
          json_extract(summary, '$.source') AS source,
          json_extract(summary, '$.piCapture') AS pi_capture
         FROM records
         WHERE session_id = ?
         ORDER BY created_at DESC
         LIMIT 1`,
      )
    : null;

  const agentFromSummaryRow = (row: unknown): HomeSessionAgentKind | null => {
    const raw = (row as { summary?: unknown } | undefined)?.summary;
    if (typeof raw !== 'string' || !raw) return null;
    try {
      return homeRowAgent(JSON.parse(raw) as HomeSessionRow);
    } catch {
      return null;
    }
  };

  const resolveByKey = (publicKey: string): HomeSessionAgentKind | null => {
    const cached = byKey.get(publicKey);
    if (cached !== undefined) return cached;
    const found =
      agentFromSummaryRow(homeByKey?.get(publicKey)) ??
      agentFromSummaryRow(homeByKey?.get(`trash:${publicKey}`)) ??
      agentFromSummaryRow(trashByKey?.get(publicKey));
    byKey.set(publicKey, found);
    return found;
  };

  const resolveBySource = (sourceId: string): HomeSessionAgentKind | null => {
    const cached = bySource.get(sourceId);
    if (cached !== undefined) return cached;
    const agentRow = agentBySource?.get(sourceId) as { agent?: unknown } | undefined;
    const found =
      agentFromSummaryRow(homeBySource?.get(sourceId)) ??
      agentFromSummaryRow(trashBySource?.get(sourceId)) ??
      parseAgentId(agentRow?.agent) ??
      (dshBySource?.get(sourceId) ? 'dsh' : null) ??
      (piBySource?.get(sourceId) ? 'pi' : null);
    bySource.set(sourceId, found);
    return found;
  };

  const resolveBySession = (sessionId: string): HomeSessionAgentKind | null => {
    const cached = bySession.get(sessionId);
    if (cached !== undefined) return cached;
    const agentRow = agentBySession?.get(sessionId) as { agent?: unknown } | undefined;
    const recRow = recordBySession?.get(sessionId) as
      | { client?: unknown; source?: unknown; pi_capture?: unknown }
      | undefined;
    const found =
      agentFromSummaryRow(homeBySession?.get(sessionId)) ??
      agentFromSummaryRow(trashBySession?.get(sessionId)) ??
      parseAgentId(agentRow?.agent) ??
      (dshBySession?.get(sessionId) ? 'dsh' : null) ??
      (piBySession?.get(sessionId) ? 'pi' : null) ??
      (recRow
        ? agentFromRecordSummaryFields(recRow.client, recRow.source, recRow.pi_capture)
        : null);
    bySession.set(sessionId, found);
    return found;
  };

  return {
    resolve(scope, sessionId, sourceId) {
      if (scope) {
        const publicKey = scope.startsWith('trash:') ? scope.slice('trash:'.length) : scope;
        const fromKey = resolveByKey(publicKey);
        if (fromKey) return fromKey;
      }
      if (sourceId) {
        const fromSource = resolveBySource(sourceId);
        if (fromSource) return fromSource;
      }
      if (sessionId) {
        const fromSession = resolveBySession(sessionId);
        if (fromSession) return fromSession;
      }
      return 'proxy';
    },
  };
}

function loadScopeAgentMap(ctx: StorageCostContext): ScopeAgentMap {
  const byKey = new Map<string, HomeSessionAgentKind>();
  const bySourceId = new Map<string, HomeSessionAgentKind>();
  const bySessionId = new Map<string, HomeSessionAgentKind>();

  const remember = (
    key: string | null,
    sessionId: string | null,
    sourceId: string | null,
    agent: HomeSessionAgentKind | null,
    overwrite = false,
  ) => {
    if (!agent) return;
    if (key && (overwrite || !byKey.has(key))) byKey.set(key, agent);
    if (sourceId && (overwrite || !bySourceId.has(sourceId))) bySourceId.set(sourceId, agent);
    if (sessionId && (overwrite || !bySessionId.has(sessionId))) bySessionId.set(sessionId, agent);
  };

  if (hasStorageTable(ctx.db, 'home_session_rows')) {
    for (const row of ctx.db
      .prepare('SELECT key, session_id, source_id, summary FROM home_session_rows')
      .all()) {
      const rawKey = String(row.key ?? '');
      const publicKey = rawKey.startsWith('trash:') ? rawKey.slice('trash:'.length) : rawKey;
      const sessionId = row.session_id != null ? String(row.session_id) : null;
      const sourceId = row.source_id != null ? String(row.source_id) : null;
      try {
        const agent = homeRowAgent(JSON.parse(String(row.summary)) as HomeSessionRow);
        remember(publicKey, sessionId, sourceId, agent);
      } catch {
        // Ignore malformed summary rows.
      }
    }
  }

  if (hasStorageTable(ctx.db, 'session_trash')) {
    for (const row of ctx.db
      .prepare('SELECT key, session_id, source_id, summary FROM session_trash')
      .all()) {
      const key = row.key != null ? String(row.key) : null;
      const sessionId = row.session_id != null ? String(row.session_id) : null;
      const sourceId = row.source_id != null ? String(row.source_id) : null;
      try {
        const agent = homeRowAgent(JSON.parse(String(row.summary)) as HomeSessionRow);
        remember(key, sessionId, sourceId, agent);
      } catch {
        // Ignore malformed trash rows.
      }
    }
  }

  if (hasStorageTable(ctx.db, 'agent_sources')) {
    for (const row of ctx.db
      .prepare("SELECT id, session_id, agent FROM agent_sources WHERE status <> 'cleaned'")
      .all()) {
      const id = String(row.id);
      remember(`source:${id}`, String(row.session_id), id, parseAgentId(row.agent) ?? null);
    }
  }

  if (hasStorageTable(ctx.db, 'dsh_sources')) {
    for (const row of ctx.db
      .prepare("SELECT id, session_id FROM dsh_sources WHERE status <> 'cleaned'")
      .all()) {
      const id = String(row.id);
      remember(`source:${id}`, String(row.session_id), id, 'dsh');
    }
  }

  if (hasStorageTable(ctx.db, 'pi_sources')) {
    for (const row of ctx.db
      .prepare("SELECT id, session_id FROM pi_sources WHERE status <> 'cleaned'")
      .all()) {
      const id = String(row.id);
      remember(`source:${id}`, String(row.session_id), id, 'pi');
    }
  }

  const fallbackResolver = createLazyScopeAgentResolver(ctx);

  return {
    resolve(scope, sessionId, sourceId) {
      if (scope) {
        const publicKey = scope.startsWith('trash:') ? scope.slice('trash:'.length) : scope;
        const fromKey = byKey.get(publicKey);
        if (fromKey) return fromKey;
      }
      if (sourceId) {
        const fromSource = bySourceId.get(sourceId);
        if (fromSource) return fromSource;
      }
      if (sessionId) {
        const fromSession = bySessionId.get(sessionId);
        if (fromSession) return fromSession;
      }
      return fallbackResolver.resolve(scope, sessionId, sourceId);
    },
  };
}

type ScopeCwdMap = {
  resolve: (
    scope: string | null | undefined,
    sessionId?: string | null,
    sourceId?: string | null,
  ) => string | null;
  isKnownNull?: (
    scope: string | null | undefined,
    sessionId?: string | null,
    sourceId?: string | null,
  ) => boolean;
};

function hasStorageTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

function safeSessionRevision(
  ctx: StorageCostContext,
  sessionId: string | null | undefined,
): string {
  if (!sessionId) return '';
  try {
    return ctx.home().revision(sessionId);
  } catch {
    return '';
  }
}

/**
 * Resolve normalized workspace (`cwd`) for a single scope using indexed point lookups,
 * avoiding full-table scans on single-workspace overview queries.
 */
function createLazyScopeCwdResolver(ctx: StorageCostContext): ScopeCwdMap {
  const byKey = new Map<string, string | null>();
  const bySource = new Map<string, string | null>();
  const bySession = new Map<string, string | null>();

  const hasHomeRows = hasStorageTable(ctx.db, 'home_session_rows');
  const hasTrash = hasStorageTable(ctx.db, 'session_trash');
  const hasPi = hasStorageTable(ctx.db, 'pi_sources') && hasStorageTable(ctx.db, 'pi_generations');
  const hasAgent = hasStorageTable(ctx.db, 'agent_sources');
  const hasDsh = hasStorageTable(ctx.db, 'dsh_sources');
  const hasDirtyRecords =
    hasStorageTable(ctx.db, 'home_cache_dirty') && hasStorageTable(ctx.db, 'records');

  const homeByKey = hasHomeRows
    ? ctx.db.prepare('SELECT cwd FROM home_session_rows WHERE key = ? AND cwd IS NOT NULL LIMIT 1')
    : null;
  const homeBySource = hasHomeRows
    ? ctx.db.prepare(
        'SELECT cwd FROM home_session_rows WHERE source_id = ? AND cwd IS NOT NULL LIMIT 1',
      )
    : null;
  const homeBySession = hasHomeRows
    ? ctx.db.prepare(
        'SELECT cwd FROM home_session_rows WHERE session_id = ? AND cwd IS NOT NULL LIMIT 1',
      )
    : null;
  const trashByKey = hasTrash
    ? ctx.db.prepare(
        `SELECT COALESCE(
            NULLIF(TRIM(json_extract(summary, '$.cwd')), ''),
            NULLIF(TRIM(json_extract(summary, '$.source.cwd')), '')
          ) AS cwd
          FROM session_trash WHERE key = ? LIMIT 1`,
      )
    : null;
  const trashBySource = hasTrash
    ? ctx.db.prepare(
        `SELECT COALESCE(
            NULLIF(TRIM(json_extract(summary, '$.cwd')), ''),
            NULLIF(TRIM(json_extract(summary, '$.source.cwd')), '')
          ) AS cwd
          FROM session_trash WHERE source_id = ? LIMIT 1`,
      )
    : null;
  const trashBySession = hasTrash
    ? ctx.db.prepare(
        `SELECT COALESCE(
            NULLIF(TRIM(json_extract(summary, '$.cwd')), ''),
            NULLIF(TRIM(json_extract(summary, '$.source.cwd')), '')
          ) AS cwd
          FROM session_trash WHERE session_id = ? LIMIT 1`,
      )
    : null;
  const piBySource = hasPi
    ? ctx.db.prepare(
        `SELECT NULLIF(TRIM(json_extract(g.checkpoint, '$.header.cwd')), '') AS cwd
          FROM pi_sources s
          JOIN pi_generations g ON g.source_id=s.id AND g.generation=s.active_generation
          WHERE s.id = ? AND s.status <> 'cleaned' LIMIT 1`,
      )
    : null;
  const piBySession = hasPi
    ? ctx.db.prepare(
        `SELECT NULLIF(TRIM(json_extract(g.checkpoint, '$.header.cwd')), '') AS cwd
          FROM pi_sources s
          JOIN pi_generations g ON g.source_id=s.id AND g.generation=s.active_generation
          WHERE s.session_id = ? AND s.status <> 'cleaned'
            AND json_extract(g.checkpoint, '$.header.cwd') IS NOT NULL
          LIMIT 1`,
      )
    : null;
  const agentBySource = hasAgent
    ? ctx.db.prepare(
        "SELECT cwd FROM agent_sources WHERE id = ? AND status <> 'cleaned' AND cwd IS NOT NULL LIMIT 1",
      )
    : null;
  const agentBySession = hasAgent
    ? ctx.db.prepare(
        "SELECT cwd FROM agent_sources WHERE session_id = ? AND status <> 'cleaned' AND cwd IS NOT NULL LIMIT 1",
      )
    : null;
  const dshBySource = hasDsh
    ? ctx.db.prepare(
        "SELECT cwd FROM dsh_sources WHERE id = ? AND status <> 'cleaned' AND cwd IS NOT NULL LIMIT 1",
      )
    : null;
  const dshBySession = hasDsh
    ? ctx.db.prepare(
        "SELECT cwd FROM dsh_sources WHERE session_id = ? AND status <> 'cleaned' AND cwd IS NOT NULL LIMIT 1",
      )
    : null;
  const dirtyRecordBySession = hasDirtyRecords
    ? ctx.db.prepare(
        `SELECT NULLIF(TRIM(json_extract(r.summary, '$.cwd')), '') AS cwd
          FROM home_cache_dirty d
          JOIN records r ON r.session_id = d.session_id
          WHERE d.session_id = ? AND json_extract(r.summary, '$.cwd') IS NOT NULL
          ORDER BY r.created_at DESC LIMIT 1`,
      )
    : null;

  const readCwd = (row: unknown): string | null =>
    normalizeOptionalCwd((row as { cwd?: unknown } | undefined)?.cwd);

  return {
    resolve(scope, sessionId, sourceId) {
      if (sessionId) {
        const dirtyCwd = readCwd(dirtyRecordBySession?.get(sessionId));
        if (dirtyCwd) return dirtyCwd;
      }
      if (scope) {
        const publicKey = scope.startsWith('trash:') ? scope.slice('trash:'.length) : scope;
        if (byKey.has(publicKey)) {
          const cached = byKey.get(publicKey) ?? null;
          if (cached) return cached;
        } else {
          const resolved =
            readCwd(homeByKey?.get(publicKey)) ??
            readCwd(homeByKey?.get(`trash:${publicKey}`)) ??
            readCwd(trashByKey?.get(publicKey));
          byKey.set(publicKey, resolved);
          if (resolved) return resolved;
        }
      }
      if (sourceId) {
        if (bySource.has(sourceId)) {
          const cached = bySource.get(sourceId) ?? null;
          if (cached) return cached;
        } else {
          const resolved =
            readCwd(homeBySource?.get(sourceId)) ??
            readCwd(trashBySource?.get(sourceId)) ??
            readCwd(piBySource?.get(sourceId)) ??
            readCwd(agentBySource?.get(sourceId)) ??
            readCwd(dshBySource?.get(sourceId));
          bySource.set(sourceId, resolved);
          if (resolved) return resolved;
        }
      }
      if (sessionId) {
        if (bySession.has(sessionId)) {
          return bySession.get(sessionId) ?? null;
        }
        const resolved =
          readCwd(homeBySession?.get(sessionId)) ??
          readCwd(trashBySession?.get(sessionId)) ??
          readCwd(piBySession?.get(sessionId)) ??
          readCwd(agentBySession?.get(sessionId)) ??
          readCwd(dshBySession?.get(sessionId));
        bySession.set(sessionId, resolved);
        return resolved;
      }
      return null;
    },
  };
}

/**
 * Resolve normalized workspace directories (`cwd`) for sessions and sources so overview
 * totals can be filtered in lockstep with the Home session table's workspace selector.
 */
function loadScopeCwdMap(ctx: StorageCostContext): ScopeCwdMap {
  const byKey = new Map<string, string>();
  const bySourceId = new Map<string, string>();
  const bySessionId = new Map<string, string>();
  const indexedNullKeys = new Set<string>();
  const indexedNullSources = new Set<string>();
  const indexedNullSessions = new Set<string>();
  const dirtySessions = new Set<string>();

  const remember = (
    key: string | null,
    sessionId: string | null,
    sourceId: string | null,
    rawCwd: unknown,
    overwrite = false,
  ) => {
    const cwd = normalizeOptionalCwd(rawCwd);
    if (!cwd) return;
    if (key) {
      const publicKey = key.startsWith('trash:') ? key.slice('trash:'.length) : key;
      if (overwrite || !byKey.has(publicKey)) byKey.set(publicKey, cwd);
    }
    if (sourceId && (overwrite || !bySourceId.has(sourceId))) bySourceId.set(sourceId, cwd);
    if (sessionId && (overwrite || !bySessionId.has(sessionId))) bySessionId.set(sessionId, cwd);
  };

  if (hasStorageTable(ctx.db, 'home_session_rows')) {
    for (const row of ctx.db
      .prepare('SELECT key, session_id, source_id, cwd FROM home_session_rows')
      .all()) {
      const key = row.key != null ? String(row.key) : null;
      const sessionId = row.session_id != null ? String(row.session_id) : null;
      const sourceId = row.source_id != null ? String(row.source_id) : null;
      if (normalizeOptionalCwd(row.cwd)) {
        remember(key, sessionId, sourceId, row.cwd);
      } else {
        if (key) {
          const publicKey = key.startsWith('trash:') ? key.slice('trash:'.length) : key;
          indexedNullKeys.add(publicKey);
        }
        if (sourceId) indexedNullSources.add(sourceId);
        if (sessionId) indexedNullSessions.add(sessionId);
      }
    }
  }

  if (hasStorageTable(ctx.db, 'session_trash')) {
    for (const row of ctx.db
      .prepare(
        `SELECT key, session_id, source_id,
          COALESCE(
            NULLIF(TRIM(json_extract(summary, '$.cwd')), ''),
            NULLIF(TRIM(json_extract(summary, '$.source.cwd')), '')
          ) AS cwd
        FROM session_trash`,
      )
      .all()) {
      remember(
        row.key != null ? String(row.key) : null,
        row.session_id != null ? String(row.session_id) : null,
        row.source_id != null ? String(row.source_id) : null,
        row.cwd,
      );
    }
  }

  if (hasStorageTable(ctx.db, 'pi_sources') && hasStorageTable(ctx.db, 'pi_generations')) {
    for (const row of ctx.db
      .prepare(
        `SELECT s.id, s.session_id,
          NULLIF(TRIM(json_extract(g.checkpoint, '$.header.cwd')), '') AS cwd
        FROM pi_sources s
        JOIN pi_generations g ON g.source_id=s.id AND g.generation=s.active_generation
        WHERE s.status <> 'cleaned' AND json_extract(g.checkpoint, '$.header.cwd') IS NOT NULL`,
      )
      .all()) {
      const id = String(row.id);
      remember(`source:${id}`, String(row.session_id), id, row.cwd);
    }
  }

  if (hasStorageTable(ctx.db, 'agent_sources')) {
    for (const row of ctx.db
      .prepare(
        "SELECT id, session_id, cwd FROM agent_sources WHERE status <> 'cleaned' AND cwd IS NOT NULL",
      )
      .all()) {
      const id = String(row.id);
      remember(`source:${id}`, String(row.session_id), id, row.cwd);
    }
  }

  if (hasStorageTable(ctx.db, 'dsh_sources')) {
    for (const row of ctx.db
      .prepare(
        "SELECT id, session_id, cwd FROM dsh_sources WHERE status <> 'cleaned' AND cwd IS NOT NULL",
      )
      .all()) {
      const id = String(row.id);
      remember(`source:${id}`, String(row.session_id), id, row.cwd);
    }
  }

  // Only inspect `records` for sessions still queued in `home_cache_dirty` (typically 0-5 rows),
  // avoiding a full-table JSON scan over historical `records`.
  if (hasStorageTable(ctx.db, 'home_cache_dirty') && hasStorageTable(ctx.db, 'records')) {
    for (const row of ctx.db
      .prepare(
        `SELECT d.session_id,
          (
            SELECT NULLIF(TRIM(json_extract(r.summary, '$.cwd')), '')
            FROM records r
            WHERE r.session_id = d.session_id AND json_extract(r.summary, '$.cwd') IS NOT NULL
            ORDER BY r.created_at DESC
            LIMIT 1
          ) AS cwd
        FROM home_cache_dirty d`,
      )
      .all()) {
      const sessionId = String(row.session_id);
      dirtySessions.add(sessionId);
      remember(`session:${sessionId}`, sessionId, null, row.cwd, true);
    }
  }

  return {
    resolve(scope, sessionId, sourceId) {
      if (scope) {
        const publicKey = scope.startsWith('trash:') ? scope.slice('trash:'.length) : scope;
        const fromKey = byKey.get(publicKey);
        if (fromKey) return fromKey;
      }
      if (sourceId) {
        const fromSource = bySourceId.get(sourceId);
        if (fromSource) return fromSource;
      }
      if (sessionId) {
        const fromSession = bySessionId.get(sessionId);
        if (fromSession) return fromSession;
      }
      return null;
    },
    isKnownNull(scope, sessionId, sourceId) {
      if (sessionId && dirtySessions.has(sessionId)) return false;
      if (scope) {
        const publicKey = scope.startsWith('trash:') ? scope.slice('trash:'.length) : scope;
        if (indexedNullKeys.has(publicKey)) return true;
      }
      if (sourceId && indexedNullSources.has(sourceId)) return true;
      if (sessionId && indexedNullSessions.has(sessionId)) return true;
      return false;
    },
  };
}

export function filterOverviewTotalsByCwd(
  totals: SessionCostTotal[] | null,
  cwd: string,
): SessionCostTotal[] | null {
  if (totals === null) return null;
  const workspace = cwd.trim();
  if (!workspace) return totals;
  if (workspace === noWorkspaceFilter) {
    return totals.filter((item) => !normalizeOptionalCwd(item.cwd));
  }
  return totals.filter((item) => normalizeOptionalCwd(item.cwd) === workspace);
}

export function filterOverviewTotalsByScope(
  totals: SessionCostTotal[] | null,
  cwd = '',
  agent = '',
): SessionCostTotal[] | null {
  if (totals === null) return null;
  const afterCwd = cwd.trim() ? filterOverviewTotalsByCwd(totals, cwd) : totals;
  if (afterCwd === null) return null;
  const normalizedAgent = normalizeOptionalAgent(agent.trim());
  if (!normalizedAgent) return afterCwd;
  return afterCwd.filter(
    (item) => (normalizeOptionalAgent(item.agent) ?? 'proxy') === normalizedAgent,
  );
}

function staleAgentArchivedCostKeys(ctx: StorageCostContext): Set<string> {
  if (!hasStorageTable(ctx.db, 'agent_sources') || !hasStorageTable(ctx.db, 'session_trash')) {
    return new Set();
  }
  const schema = ctx.db
    .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='session_trash'")
    .get() as { sql?: unknown } | undefined;
  if (!schema || !String(schema.sql ?? '').includes('record_ids')) return new Set();
  const liveRecordsClause = hasStorageTable(ctx.db, 'records')
    ? ' OR EXISTS (SELECT 1 FROM records r WHERE r.session_id = s.session_id)'
    : '';
  const rows = ctx.db
    .prepare(
      `SELECT DISTINCT t.key
         FROM agent_sources s
         JOIN session_trash t ON t.session_id = s.session_id
        WHERE s.status <> 'cleaned'
          AND (
            (t.kind = 'dsh' AND s.agent = 'dsh')
            OR (
              t.kind = 'agent'
              AND COALESCE(
                NULLIF(TRIM(json_extract(t.summary, '$.agentSource.agent')), ''),
                NULLIF(TRIM(json_extract(t.summary, '$.client')), ''),
                s.agent
              ) = s.agent
            )
          )
          AND (t.record_ids IS NOT NULL${liveRecordsClause})`,
    )
    .all() as Array<{ key?: unknown }>;
  return new Set(
    rows.map((row) => (row.key != null ? String(row.key) : '')).filter((key) => key.length > 0),
  );
}

/**
 * Archived recycle-bin snapshots preserve the deletion-time SessionCostTotal (except stale agent
 * keys); do not recompute them with newer pairing rules, since the snapshot is archived history.
 * Their coverage sets still suppress re-imported live copies.
 */
function loadArchivedHistory(
  ctx: StorageCostContext,
  cwds?: ScopeCwdMap,
  agents?: ScopeAgentMap,
): {
  coverage: Map<string, Set<string> | null>;
  totals: SessionCostTotal[];
} {
  const coverage = new Map<string, Set<string> | null>();
  const totals: SessionCostTotal[] = [];
  if (
    !ctx.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='deleted_session_costs'")
      .get()
  )
    return { coverage, totals };
  const hasCoverage = ctx.db
    .prepare('PRAGMA table_info(deleted_session_costs)')
    .all()
    .some((column) => column.name === 'coverage');
  const staleAgentKeys = staleAgentArchivedCostKeys(ctx);
  for (const row of ctx.db
    .prepare(
      `SELECT key, session_id, source_id, summary${hasCoverage ? ', coverage' : ', NULL AS coverage'}
        FROM deleted_session_costs`,
    )
    .all()) {
    const primary =
      row.source_id !== null && row.source_id !== undefined ? String(row.source_id) : null;
    const key = row.key !== null && row.key !== undefined ? String(row.key) : null;
    const sessionId =
      row.session_id !== null && row.session_id !== undefined ? String(row.session_id) : null;
    mergeArchivedHistoryCoverage(coverage, decodeArchivedHistoryCoverage(row.coverage, primary));
    if (key && staleAgentKeys.has(key)) continue;
    try {
      const summary = JSON.parse(String(row.summary)) as SessionCostTotal & {
        rescanCosts?: unknown;
      };
      delete summary.rescanCosts;
      const existingCwd = normalizeOptionalCwd(summary.cwd);
      const resolvedCwd = existingCwd ?? (cwds ? cwds.resolve(key, sessionId, primary) : null);
      const existingAgent = normalizeOptionalAgent(summary.agent);
      const resolvedAgent =
        existingAgent ?? (agents ? agents.resolve(key, sessionId, primary) : null);
      totals.push(withOptionalScopeMeta(summary, resolvedCwd, resolvedAgent));
    } catch {
      /* Ignore malformed rows. */
    }
  }
  return { coverage, totals };
}

/**
 * Only sources participating in a parent/child clone link share deduplication state; regular
 * sessions keep their own per-session cache entries and do not invalidate the clone group.
 */
function cloneGroupFingerprint(
  ctx: StorageCostContext,
  sources: ReturnType<typeof sessionCostSources>,
  cloneSources: ReturnType<typeof sessionCostSources>,
  archivedHistory: Map<string, Set<string> | null> = loadArchivedHistory(ctx).coverage,
): string {
  const counts = new Map<string, number>();
  for (const source of sources) {
    const session = String(source.sessionId);
    counts.set(session, (counts.get(session) ?? 0) + 1);
  }
  const sessionRevisions = [...new Set(cloneSources.map((source) => String(source.sessionId)))]
    .sort()
    .map((session) => [session, counts.get(session) ?? 0, ctx.home().revision(session)]);
  const cloneCoverage = cloneSources.map((source) => [
    String(source.id),
    historyCoverageFingerprint(archivedHistory.get(String(source.id))),
  ]);
  return createHash('sha256')
    .update(
      JSON.stringify([getSessionTotalsVersion(), cloneSources, sessionRevisions, cloneCoverage]),
    )
    .digest('hex');
}

export function sessionCostPreparation(ctx: StorageCostContext) {
  const sources = sessionCostSources(ctx);
  if (!sources.length) return [];
  const cloneSources = cloneParticipantSources(sources);
  const cloneIds = new Set(cloneSources.map((source) => String(source.id)));
  let clonesCached = false;
  if (cloneSources.length) {
    const fingerprint = cloneGroupFingerprint(
      ctx,
      sources,
      cloneSources,
      loadArchivedHistory(ctx).coverage,
    );
    const cached = ctx.db
      .prepare('SELECT fingerprint FROM session_cost_totals WHERE scope = ?')
      .get('clones:group');
    clonesCached = cached?.fingerprint === fingerprint;
  }
  const prepared = new Map(
    ctx.db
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
      cost.version === getPiCostViewVersion();
    let identityReady = !identity;
    if (identity) {
      const cached = ctx.state.cloneIdentities.get(id);
      const expectedRevision = safeSessionRevision(ctx, String(source.sessionId));
      identityReady =
        cached !== undefined &&
        cached.generation === source.generation &&
        cached.offset === source.offset &&
        cached.sessionRevision === expectedRevision;
    }
    if (!costReady || !identityReady) needed.push({ id, identity });
  }
  return needed;
}

export function prepareSessionCostBatch(
  ctx: StorageCostContext,
  token: string,
  sourceId: string,
  identity: boolean,
  sliceMs = 0,
): boolean {
  const source = ctx.db
    .prepare(`SELECT s.active_generation AS generation, s.session_id AS sessionId, g.offset
      FROM pi_sources s JOIN pi_generations g ON g.source_id=s.id AND g.generation=s.active_generation
      WHERE s.id=?`)
    .get(sourceId);
  if (!source) {
    ctx.state.costBatches.delete(token);
    return true;
  }
  let batch = ctx.state.costBatches.get(token);
  if (!batch) {
    const cached = ctx.db
      .prepare('SELECT generation, offset, version FROM pi_cost_views WHERE source_id=?')
      .get(sourceId);
    const identityCache = ctx.state.cloneIdentities.get(sourceId);
    const expectedRevision = safeSessionRevision(
      ctx,
      source.sessionId != null ? String(source.sessionId) : null,
    );
    if (
      cached?.generation === source.generation &&
      cached?.offset === source.offset &&
      cached?.version === getPiCostViewVersion() &&
      (!identity ||
        (identityCache !== undefined &&
          identityCache.generation === source.generation &&
          identityCache.offset === source.offset &&
          identityCache.sessionRevision === expectedRevision))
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
    ctx.state.costBatches.set(token, batch);
  }
  if (
    batch.sourceId !== sourceId ||
    batch.identity !== identity ||
    batch.generation !== source.generation ||
    batch.offset !== source.offset
  ) {
    ctx.state.costBatches.delete(token);
    return true;
  }
  const deadline = sliceMs > 0 ? performance.now() + sliceMs : 0;
  const maxPages = sliceMs > 0 ? 16 : 1;
  for (let pages = 0; pages < maxPages; pages++) {
    const rows = listPiCostEntries(ctx, sourceId, batch.after, 32);
    batch.rows.push(...rows);
    if (rows.length < 32) {
      try {
        prepareSessionCostSource(ctx, sourceId, identity, batch.rows);
      } finally {
        ctx.state.costBatches.delete(token);
      }
      return true;
    }
    const last = rows.at(-1);
    if (last) batch.after = last.offset;
    if (deadline === 0 || performance.now() >= deadline) return false;
  }
  return false;
}

export function prepareSessionCostSource(
  ctx: StorageCostContext,
  sourceId: string,
  identity: boolean,
  preparedRows?: PiCostEntry[],
): void {
  const source = ctx.db
    .prepare(
      `SELECT s.active_generation AS generation, s.session_id AS sessionId, g.offset,
        json_extract(g.checkpoint, '$.requestFormat') AS requestFormat
        FROM pi_sources s JOIN pi_generations g ON g.source_id=s.id AND g.generation=s.active_generation WHERE s.id=?`,
    )
    .get(sourceId) as
    | {
        generation: unknown;
        sessionId?: unknown;
        offset: unknown;
        requestFormat?: unknown;
      }
    | undefined;
  if (!source) return;
  listPiCostRecords(ctx, sourceId, preparedRows);
  if (!identity) return;
  const sessionId = typeof source.sessionId === 'string' ? source.sessionId : null;
  const sessionRevision = safeSessionRevision(ctx, sessionId);
  const cached = ctx.state.cloneIdentities.get(sourceId);
  if (
    cached &&
    cached.generation === source.generation &&
    cached.offset === source.offset &&
    cached.sessionRevision === sessionRevision
  )
    return;
  const entryRecords = (preparedRows ?? listPiCostEntries(ctx, sourceId)).flatMap((entry) => {
    if (entry.type !== 'message' || entry.raw.message.role !== 'assistant') return [];
    const responseId = entry.raw.message.responseId;
    return [
      {
        id: entry.id,
        contentHash: entry.contentHash,
        ...(typeof responseId === 'string' && responseId ? { responseId } : {}),
      },
    ];
  });
  let records = entryRecords;
  if (source.requestFormat === 'requests' || !records.length) {
    const historyRecords: { id: string; contentHash: string; responseId?: string }[] = [];
    if (sessionId) {
      const rows = ctx.db
        .prepare(
          `SELECT summary FROM records
            WHERE session_id = ? AND json_extract(summary, '$.piHistory.sourceId') = ?`,
        )
        .all(sessionId, sourceId) as Array<{ summary?: unknown }>;
      for (const row of rows) {
        try {
          const summary = JSON.parse(String(row.summary)) as Record<string, unknown>;
          const meta = summary.piHistory;
          if (!meta || typeof meta !== 'object') continue;
          const { entryId, contentHash } = meta as Record<string, unknown>;
          if (typeof entryId !== 'string' || typeof contentHash !== 'string') continue;
          const responseId = summary.responseId;
          historyRecords.push({
            id: entryId,
            contentHash,
            ...(typeof responseId === 'string' && responseId ? { responseId } : {}),
          });
        } catch {
          // Ignore malformed record summaries.
        }
      }
    }
    records =
      source.requestFormat === 'requests' || historyRecords.length ? historyRecords : entryRecords;
  }
  ctx.state.cloneIdentities.set(sourceId, {
    generation: source.generation,
    offset: source.offset,
    sessionRevision,
    records,
  });
}

export function clearOverviewSnapshot(ctx: StorageCostContext, invalidate = true): void {
  if (invalidate) ctx.bumpOverviewRevision();
  ctx.state.cloneIdentities.clear();
  ctx.db
    .prepare("DELETE FROM session_cost_totals WHERE scope IN ('clones:global', 'clones:group')")
    .run();
}

export function lastSessionCostTotals(ctx: StorageCostContext): SessionCostTotal[] | null {
  const row = ctx.db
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

function isCloneWorkspace(ctx: StorageCostContext, workspace: string): boolean {
  const cloneSources = cloneParticipantSources(sessionCostSources(ctx));
  if (!cloneSources.length) return false;
  const isNoWorkspace = workspace === noWorkspaceFilter;
  const cwds = createLazyScopeCwdResolver(ctx);
  for (const source of cloneSources) {
    const sourceId = String(source.id);
    const sessionId = String(source.sessionId);
    for (const scope of [`session:${sessionId}`, `source:${sourceId}`]) {
      const cwd = cwds.resolve(scope, sessionId, sourceId);
      if (isNoWorkspace ? cwd === null : cwd === workspace) return true;
    }
  }
  return false;
}

/**
 * Fast indexed workspace/agent overview lookup using `home_session_rows` plus matching
 * `deleted_session_costs`; clone scopes reuse the scoped read-only clone group calculation.
 * Returns in milliseconds even when the full-database `overview:snapshot` is stale or pre-upgrade.
 */
function homeScopedOverview(
  ctx: StorageCostContext,
  workspace: string,
  agentFilter: HomeSessionAgentKind | null,
): { totals: SessionCostTotal[]; stale: boolean } {
  const hasWorkspace = workspace.length > 0;
  const isNoWorkspace = workspace === noWorkspaceFilter;
  const totals: SessionCostTotal[] = [];
  const seenKeys = new Set<string>();
  const sources = sessionCostSources(ctx);
  const cloneSources = !agentFilter || agentFilter === 'pi' ? cloneParticipantSources(sources) : [];
  const cloneIds = new Set(cloneSources.map((source) => String(source.id)));
  const cwds = createLazyScopeCwdResolver(ctx);
  const agents = createLazyScopeAgentResolver(ctx);
  const dirtyCwds = loadDirtyLiveSessionCwds(ctx, cwds);
  const scopedTotals = (): SessionCostTotal[] => {
    const iterator = sessionCostTotalsSteps(
      ctx,
      false,
      hasWorkspace ? workspace : undefined,
      agentFilter ?? undefined,
    );
    for (;;) {
      const step = iterator.next();
      if (step.done) return step.value;
    }
  };
  const pendingStale = (): boolean => {
    if (hasWorkspace) return workspaceHasPendingSessions(ctx, workspace, dirtyCwds);
    if (!dirtyCwds?.size || !agentFilter) return false;
    for (const sessionId of dirtyCwds.keys()) {
      if (agents.resolve(`session:${sessionId}`, sessionId) === agentFilter) return true;
    }
    return false;
  };
  for (const source of cloneSources) {
    const sourceId = String(source.id);
    const sessionId = String(source.sessionId);
    if (!hasWorkspace) {
      return {
        totals: scopedTotals(),
        stale: hasAnyIndexedRows(ctx) ? pendingStale() : false,
      };
    }
    for (const scope of [`session:${sessionId}`, `source:${sourceId}`]) {
      const cwd = cwds.resolve(scope, sessionId, sourceId);
      if (isNoWorkspace ? cwd === null : cwd === workspace)
        return {
          totals: scopedTotals(),
          stale: hasAnyIndexedRows(ctx) ? pendingStale() : false,
        };
    }
  }
  const { coverage: archivedHistory, totals: archivedTotals } = loadArchivedHistory(
    ctx,
    cwds,
    agents,
  );
  if (hasStorageTable(ctx.db, 'home_session_rows')) {
    const hasCostTotals = hasStorageTable(ctx.db, 'session_cost_totals');
    const selectCols = hasCostTotals
      ? `SELECT
          h.key,
          h.session_id,
          h.source_id,
          h.cwd,
          h.summary AS home_summary,
          COALESCE(json_extract(h.summary, '$.loomDeleted'), 0) AS is_trashed,
          c.fingerprint AS cached_fingerprint,
          c.summary AS cached_summary
        FROM home_session_rows h
        LEFT JOIN session_cost_totals c ON c.scope = h.key`
      : `SELECT
          h.key,
          h.session_id,
          h.source_id,
          h.cwd,
          h.summary AS home_summary,
          COALESCE(json_extract(h.summary, '$.loomDeleted'), 0) AS is_trashed,
          NULL AS cached_fingerprint,
          NULL AS cached_summary
        FROM home_session_rows h`;
    const rows = (
      !hasWorkspace
        ? ctx.db.prepare(selectCols).all()
        : isNoWorkspace
          ? ctx.db.prepare(`${selectCols} WHERE h.cwd IS NULL`).all()
          : ctx.db.prepare(`${selectCols} WHERE h.cwd = ?`).all(workspace)
    ) as Array<{
      key?: unknown;
      session_id?: unknown;
      source_id?: unknown;
      cwd?: unknown;
      home_summary?: unknown;
      is_trashed?: unknown;
      cached_fingerprint?: unknown;
      cached_summary?: unknown;
    }>;

    for (const row of rows) {
      const rawKey = String(row.key ?? '');
      const publicKey = rawKey.startsWith('trash:') ? rawKey.slice('trash:'.length) : rawKey;
      const sessionId = row.session_id != null ? String(row.session_id) : '';
      const sourceId =
        row.source_id != null && String(row.source_id) ? String(row.source_id) : null;
      const isTrashed = Number(row.is_trashed ?? 0) === 1 || rawKey.startsWith('trash:');
      if (isTrashed) continue;
      let rowAgent: HomeSessionAgentKind = 'proxy';
      if (typeof row.home_summary === 'string' && row.home_summary) {
        try {
          rowAgent = homeRowAgent(JSON.parse(row.home_summary) as HomeSessionRow);
        } catch {
          rowAgent = agents.resolve(publicKey, sessionId, sourceId);
        }
      } else {
        rowAgent = agents.resolve(publicKey, sessionId, sourceId);
      }
      if (agentFilter && rowAgent !== agentFilter) continue;
      if (sourceId && cloneIds.has(sourceId))
        return {
          totals: scopedTotals(),
          stale: hasAnyIndexedRows(ctx) ? pendingStale() : false,
        };
      const rowCwd = normalizeOptionalCwd(row.cwd);
      if (
        hasWorkspace &&
        sessionId &&
        dirtyCwds?.has(sessionId) &&
        (dirtyCwds.get(sessionId) ?? null) !== rowCwd
      )
        continue;
      if (!publicKey || seenKeys.has(publicKey)) continue;
      seenKeys.add(publicKey);
      if (sessionId) {
        const isConflictRow = publicKey.startsWith('source:');
        const preloadedCache =
          row.cached_fingerprint != null && row.cached_summary != null
            ? { fingerprint: row.cached_fingerprint, summary: row.cached_summary }
            : null;
        const total = sessionCostTotalForScope(
          ctx,
          publicKey,
          sessionId,
          sourceId,
          isConflictRow,
          cwds,
          archivedHistory,
          preloadedCache,
          false,
          agents,
        );
        if (sourceId && archivedHistory.has(sourceId) && total.count === 0 && total.amount === 0) {
          continue;
        }
        totals.push(withOptionalScopeMeta(total, rowCwd, rowAgent));
      }
    }
  }

  for (const summary of archivedTotals) {
    if (hasWorkspace) {
      const cwd = normalizeOptionalCwd(summary.cwd);
      const matchesCwd = isNoWorkspace ? cwd === null : cwd === workspace;
      if (!matchesCwd) continue;
    }
    if (agentFilter) {
      const summaryAgent = normalizeOptionalAgent(summary.agent) ?? 'proxy';
      if (summaryAgent !== agentFilter) continue;
    }
    totals.push(summary);
  }

  return { totals, stale: pendingStale() };
}

function hasDirtyHomeCacheRows(ctx: StorageCostContext): boolean {
  if (!hasStorageTable(ctx.db, 'home_cache_dirty')) return false;
  return Boolean(ctx.db.prepare('SELECT 1 FROM home_cache_dirty LIMIT 1').get());
}

function hasAnyIndexedRows(ctx: StorageCostContext): boolean {
  if (!hasStorageTable(ctx.db, 'home_session_rows')) return false;
  return Boolean(ctx.db.prepare('SELECT 1 FROM home_session_rows LIMIT 1').get());
}

function loadDirtyLiveSessionCwds(
  ctx: StorageCostContext,
  cwds: ScopeCwdMap,
): Map<string, string | null> | null {
  if (!hasStorageTable(ctx.db, 'home_cache_dirty')) return null;
  const dirty = ctx.db.prepare('SELECT session_id FROM home_cache_dirty').all() as Array<{
    session_id?: unknown;
  }>;
  if (!dirty.length) return new Map();
  const hasRecords = hasStorageTable(ctx.db, 'records')
    ? ctx.db.prepare('SELECT 1 FROM records WHERE session_id = ? LIMIT 1')
    : null;
  const hasPiSources =
    hasStorageTable(ctx.db, 'pi_sources') && hasStorageTable(ctx.db, 'pi_generations')
      ? ctx.db.prepare(
          `SELECT 1 FROM pi_sources s
            JOIN pi_generations g ON g.source_id=s.id AND g.generation=s.active_generation
            WHERE s.session_id = ? AND s.status <> 'cleaned' LIMIT 1`,
        )
      : null;
  const hasDshSources = hasStorageTable(ctx.db, 'dsh_sources')
    ? ctx.db.prepare(
        "SELECT 1 FROM dsh_sources WHERE session_id = ? AND status <> 'cleaned' LIMIT 1",
      )
    : null;
  const hasAgentSources = hasStorageTable(ctx.db, 'agent_sources')
    ? ctx.db.prepare(
        "SELECT 1 FROM agent_sources WHERE session_id = ? AND status <> 'cleaned' LIMIT 1",
      )
    : null;
  const recordCwd = hasStorageTable(ctx.db, 'records')
    ? ctx.db.prepare(
        `SELECT NULLIF(TRIM(json_extract(summary, '$.cwd')), '') AS cwd FROM records
          WHERE session_id = ? AND json_extract(summary, '$.cwd') IS NOT NULL
          ORDER BY created_at DESC LIMIT 1`,
      )
    : null;
  const piSourceCwd = hasPiSources
    ? ctx.db.prepare(
        `SELECT NULLIF(TRIM(json_extract(g.checkpoint, '$.header.cwd')), '') AS cwd
          FROM pi_sources s
          JOIN pi_generations g ON g.source_id=s.id AND g.generation=s.active_generation
          WHERE s.session_id = ? AND s.status <> 'cleaned'
            AND json_extract(g.checkpoint, '$.header.cwd') IS NOT NULL
          ORDER BY s.id LIMIT 1`,
      )
    : null;
  const dshSourceCwd = hasDshSources
    ? ctx.db.prepare(
        `SELECT NULLIF(TRIM(cwd), '') AS cwd FROM dsh_sources
          WHERE session_id = ? AND status <> 'cleaned' AND cwd IS NOT NULL
          ORDER BY id LIMIT 1`,
      )
    : null;
  const agentSourceCwd = hasAgentSources
    ? ctx.db.prepare(
        `SELECT NULLIF(TRIM(cwd), '') AS cwd FROM agent_sources
          WHERE session_id = ? AND status <> 'cleaned' AND cwd IS NOT NULL
          ORDER BY id LIMIT 1`,
      )
    : null;
  const rowCwd = (row: unknown): string | null => {
    const cwd = (row as { cwd?: unknown } | undefined)?.cwd;
    return typeof cwd === 'string' && cwd ? cwd : null;
  };
  const result = new Map<string, string | null>();
  for (const row of dirty) {
    const sessionId = row.session_id != null ? String(row.session_id) : '';
    if (!sessionId) continue;
    const live = Boolean(
      hasRecords?.get(sessionId) ||
        hasPiSources?.get(sessionId) ||
        hasDshSources?.get(sessionId) ||
        hasAgentSources?.get(sessionId),
    );
    if (!live) continue;
    const cwd =
      rowCwd(recordCwd?.get(sessionId)) ??
      rowCwd(piSourceCwd?.get(sessionId)) ??
      rowCwd(dshSourceCwd?.get(sessionId)) ??
      rowCwd(agentSourceCwd?.get(sessionId)) ??
      cwds.resolve(`session:${sessionId}`, sessionId);
    result.set(sessionId, cwd);
  }
  return result;
}

/**
 * Detect live dirty sessions whose workspace assignment is not reflected in `home_session_rows`.
 * Sessions already indexed under their current workspace are recomputed in place by the indexed
 * overview, so they keep `stale: false`. A migrated session invalidates both its old workspace.
 * purged/deleted dirty sessions without records or active sources are ignored.
 */
function workspaceHasPendingSessions(
  ctx: StorageCostContext,
  workspace: string,
  dirtySessions: Map<string, string | null> | null,
): boolean {
  if (!dirtySessions?.size || !hasStorageTable(ctx.db, 'home_session_rows')) return false;
  const indexed = ctx.db
    .prepare(
      `SELECT h.session_id, h.cwd
         FROM home_session_rows h
         JOIN home_cache_dirty d ON d.session_id = h.session_id`,
    )
    .all() as Array<{ session_id?: unknown; cwd?: unknown }>;
  const rowCwds = new Map<string, Set<string | null>>();
  for (const row of indexed) {
    const sessionId = row.session_id != null ? String(row.session_id) : '';
    if (!sessionId) continue;
    const set = rowCwds.get(sessionId) ?? new Set<string | null>();
    set.add(normalizeOptionalCwd(row.cwd));
    rowCwds.set(sessionId, set);
  }
  const isNoWorkspace = workspace === noWorkspaceFilter;
  for (const [sessionId, currentCwd] of dirtySessions) {
    const rows = rowCwds.get(sessionId) ?? new Set<string | null>();
    const reflected = rows.size > 0 && [...rows].every((rowCwd) => rowCwd === currentCwd);
    if (reflected) continue;
    if (isNoWorkspace) {
      if (currentCwd === null || rows.has(null)) return true;
    } else if (currentCwd === workspace || rows.has(workspace)) {
      return true;
    }
  }
  return false;
}

export interface HomeOverviewSnapshot {
  totals: SessionCostTotal[] | null;
  generatedAt: string | null;
  stale: boolean;
  hasCwd?: boolean;
  hasAgent?: boolean;
}

export function homeOverviewSnapshot(
  ctx: StorageCostContext,
  cwd?: string,
  agent?: string,
): HomeOverviewSnapshot {
  const revision = ctx.home().revision();
  const row = ctx.db
    .prepare(
      "SELECT summary,revision,fingerprint FROM session_cost_totals WHERE scope='overview:snapshot'",
    )
    .get();
  let metadata: { generatedAt?: string; revision?: string; hasCwd?: boolean; hasAgent?: boolean } =
    {};
  try {
    metadata = JSON.parse(String(row?.revision ?? '{}'));
  } catch {
    /* Older snapshots have no timestamp. */
  }
  const hasCwd = metadata.hasCwd === true;
  const hasAgent = metadata.hasAgent === true;
  const stale =
    !row || row.fingerprint !== getSessionTotalsVersion() || metadata.revision !== revision;
  const workspace = typeof cwd === 'string' ? cwd.trim() : '';
  const agentFilter = typeof agent === 'string' ? normalizeOptionalAgent(agent.trim()) : null;
  if (workspace || agentFilter) {
    const canUseFullSnapshot = !stale && (!workspace || hasCwd) && (!agentFilter || hasAgent);
    const fullTotals = canUseFullSnapshot ? lastSessionCostTotals(ctx) : null;
    let pending = false;
    // A fresh full snapshot must still defer to pending dirty sessions even before the first
    // home_session_rows index is written; clone workspaces keep their own early fast path.
    if (fullTotals !== null && hasDirtyHomeCacheRows(ctx)) {
      const dirtyCwds = loadDirtyLiveSessionCwds(ctx, createLazyScopeCwdResolver(ctx));
      if (workspace) {
        pending = workspaceHasPendingSessions(ctx, workspace, dirtyCwds);
        if (pending && !hasAnyIndexedRows(ctx) && isCloneWorkspace(ctx, workspace)) pending = false;
      } else if (agentFilter && dirtyCwds?.size) {
        const agents = createLazyScopeAgentResolver(ctx);
        for (const sessionId of dirtyCwds.keys()) {
          if (agents.resolve(`session:${sessionId}`, sessionId) === agentFilter) {
            pending = true;
            break;
          }
        }
      }
    }
    if (fullTotals !== null && !pending) {
      return {
        totals: filterOverviewTotalsByScope(fullTotals, workspace, agentFilter ?? ''),
        generatedAt: metadata.generatedAt ?? null,
        stale: false,
        hasCwd: true,
        hasAgent: true,
      };
    }
    // Before the first home index exists, keep the full snapshot's scoped totals (cost-storage
    // fresh overview contract) while still reporting pending dirty sessions as stale.
    if (fullTotals !== null && !hasAnyIndexedRows(ctx)) {
      return {
        totals: filterOverviewTotalsByScope(fullTotals, workspace, agentFilter ?? ''),
        generatedAt: metadata.generatedAt ?? null,
        stale: true,
        hasCwd: true,
        hasAgent: true,
      };
    }
    const overview = homeScopedOverview(ctx, workspace, agentFilter);
    return {
      totals: overview.totals,
      generatedAt: new Date().toISOString(),
      stale: overview.stale,
      hasCwd: true,
      hasAgent: true,
    };
  }
  return {
    totals: lastSessionCostTotals(ctx),
    generatedAt: metadata.generatedAt ?? null,
    stale,
    hasCwd,
    hasAgent,
  };
}

function saveOverviewSnapshot(
  ctx: StorageCostContext,
  totals: SessionCostTotal[],
  revision = ctx.home().revision(),
): void {
  ctx.db
    .prepare(`INSERT INTO session_cost_totals (scope,fingerprint,summary,revision) VALUES ('overview:snapshot',?,?,?)
      ON CONFLICT(scope) DO UPDATE SET fingerprint=excluded.fingerprint,summary=excluded.summary,revision=excluded.revision`)
    .run(
      getSessionTotalsVersion(),
      JSON.stringify(totals),
      JSON.stringify({
        generatedAt: new Date().toISOString(),
        revision,
        hasCwd: true,
        hasAgent: true,
      }),
    );
}

/** Return false if any source changed while its cost data was being prepared. */
function sessionCostsPrepared(ctx: StorageCostContext): boolean {
  return sessionCostPreparation(ctx).length === 0;
}

export function listPreparedSessionCostTotals(ctx: StorageCostContext): SessionCostTotal[] | null {
  return sessionCostsPrepared(ctx) ? listSessionCostTotals(ctx) : null;
}

export function nextTotalsBatch(
  ctx: StorageCostContext,
  token: string,
  sliceMs = 0,
): { done: boolean; result?: SessionCostTotal[] | null } {
  let batch = ctx.state.totalsBatches.get(token);
  if (!batch) {
    if (!sessionCostsPrepared(ctx)) return { done: true, result: null };
    batch = {
      sources: JSON.stringify(sessionCostSources(ctx)),
      revision: ctx.getOverviewRevision(),
      homeRevision: ctx.home().revision(),
      iterator: sessionCostTotalsSteps(ctx, true),
    };
    ctx.state.totalsBatches.set(token, batch);
  }
  const deadline = sliceMs > 0 ? performance.now() + sliceMs : 0;
  const maxSteps = sliceMs > 0 ? 256 : 1;
  try {
    for (let steps = 0; steps < maxSteps; steps++) {
      const step = batch.iterator.next();
      if (step.done) {
        ctx.state.totalsBatches.delete(token);
        const result =
          batch.sources === JSON.stringify(sessionCostSources(ctx)) ? step.value : null;
        // Captures are the immutable metadata array read at iterator start. Concurrent request
        // writes make this a stale snapshot, but must not discard every completed calculation.
        // Backfilling `request_costs` during this own calculation bumps `home_cache_state.revision`
        // without changing `overviewRevision`, so save the latest home revision when no write raced.
        if (result) {
          const savedRevision =
            batch.revision === ctx.getOverviewRevision()
              ? ctx.home().revision()
              : batch.homeRevision;
          saveOverviewSnapshot(ctx, result, savedRevision);
        }
        return { done: true, result };
      }
      if (deadline === 0 || performance.now() >= deadline) return { done: false };
    }
    return { done: false };
  } catch (error) {
    ctx.state.totalsBatches.delete(token);
    if (error instanceof Error && error.message === 'Pi cost preparation expired')
      return { done: true, result: null };
    throw error;
  }
}

/** Persist each session total against its active history and captured request summaries. */
export function listSessionCostTotals(ctx: StorageCostContext): SessionCostTotal[] {
  const iterator = sessionCostTotalsSteps(ctx);
  for (;;) {
    const step = iterator.next();
    if (step.done) {
      saveOverviewSnapshot(ctx, step.value);
      return step.value;
    }
  }
}

export function summarizeCostRecords(records: readonly CostRecord[]): SessionCostTotal {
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

function agentFallbackCostTotal(
  ctx: StorageCostContext,
  sessionId: string,
  base: SessionCostTotal,
): SessionCostTotal {
  if (base.totalCount > 0) return base;
  const agentSources = listAgentSources(ctx.db, { sessionIds: [sessionId] });
  const primary = agentSources.find((item) => item.status === 'available') ?? agentSources[0];
  if (!primary) return base;
  const fallbacks = agentSourceCostRecords(primary);
  return fallbacks.length > 0 ? summarizeCostRecords(fallbacks) : base;
}

export function snapshotSessionCostTotal(
  ctx: StorageCostContext,
  key: string,
  sessionId: string,
  sourceId: string | null,
  isConflictRow: boolean,
): SessionCostTotal {
  const cwds = loadScopeCwdMap(ctx);
  const agents = loadScopeAgentMap(ctx);
  const { coverage: archivedHistory } = loadArchivedHistory(ctx, cwds, agents);
  return sessionCostTotalForScope(
    ctx,
    key,
    sessionId,
    sourceId,
    isConflictRow,
    cwds,
    archivedHistory,
    undefined,
    true,
    agents,
  );
}

function sessionCostTotalForScope(
  ctx: StorageCostContext,
  key: string,
  sessionId: string,
  sourceId: string | null,
  isConflictRow: boolean,
  cwds: ScopeCwdMap,
  archivedHistory: Map<string, Set<string> | null>,
  preloadedCache?: { fingerprint: unknown; summary: unknown } | null,
  allowEmptyAgentFallback = true,
  agents?: ScopeAgentMap,
): SessionCostTotal {
  const resolvedCwd = cwds.resolve(key, sessionId, sourceId);
  const resolvedAgent = agents ? agents.resolve(key, sessionId, sourceId) : null;
  if (!isConflictRow) {
    let revision: string | undefined;
    try {
      revision = ctx.home().revision(sessionId);
    } catch {
      revision = undefined;
    }
    if (revision !== undefined) {
      const sourceInfo = sourceId
        ? (ctx.db
            .prepare(
              `SELECT s.id, s.active_generation AS generation, g.offset
                FROM pi_sources s LEFT JOIN pi_generations g
                ON g.source_id = s.id AND g.generation = s.active_generation
                WHERE s.id = ?`,
            )
            .get(sourceId) as { id?: string; generation?: number; offset?: number } | undefined)
        : undefined;
      const coverageFp = sourceInfo?.id
        ? historyCoverageFingerprint(archivedHistory.get(String(sourceInfo.id)))
        : '';
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify([
            getSessionTotalsVersion(),
            sourceInfo?.id,
            sourceInfo?.generation,
            sourceInfo?.offset,
            coverageFp,
            revision,
          ]),
        )
        .digest('hex');
      const cached =
        preloadedCache !== undefined
          ? preloadedCache
          : (ctx.db
              .prepare('SELECT fingerprint, summary FROM session_cost_totals WHERE scope = ?')
              .get(key) as { fingerprint?: unknown; summary?: unknown } | undefined);
      if (cached?.fingerprint === fingerprint) {
        try {
          const cachedTotal = JSON.parse(String(cached.summary)) as SessionCostTotal;
          if (
            !(
              sourceInfo?.id &&
              archivedHistory.has(String(sourceInfo.id)) &&
              cachedTotal.count === 0 &&
              cachedTotal.amount === 0
            )
          ) {
            return withOptionalScopeMeta(
              cachedTotal,
              normalizeOptionalCwd(cachedTotal.cwd) ?? resolvedCwd,
              normalizeOptionalAgent(cachedTotal.agent) ?? resolvedAgent,
            );
          }
        } catch {
          // Fall through to recompute when a cached total row is malformed.
        }
      }
    }
  }
  const actual = isConflictRow
    ? []
    : ctx
        .list([sessionId], !ctx.deferCostWrites, undefined, true)
        .map((record) => ({
          ...record.summary,
          branchId: record.branchId,
          createdAt: record.createdAt,
        }))
        .filter((record) => !isArchivedPiHistoryRecord(record, archivedHistory));
  let history: Array<Record<string, unknown>> = [];
  if (sourceId) {
    const coverage = archivedHistory.get(sourceId);
    if (coverage !== null) {
      try {
        const rawHistory = listPiCostRecords(ctx, sourceId);
        history =
          coverage === undefined
            ? rawHistory
            : rawHistory.filter((record) => !coverage.has(piHistoryRecordKey(record)));
      } catch {
        history = [];
      }
    }
  }
  const baseTotal = summarizeCostRecords(reconcileSessionRecords(history, actual));
  const result =
    !sourceId && !isConflictRow && (allowEmptyAgentFallback || actual.length > 0)
      ? agentFallbackCostTotal(ctx, sessionId, baseTotal)
      : baseTotal;
  const fallbackActualCwd =
    actual.map((record) => normalizeOptionalCwd((record as { cwd?: unknown }).cwd)).find(Boolean) ??
    null;
  const fallbackActualAgent =
    actual
      .map((record) =>
        agentFromRecordSummaryFields(
          (record as { client?: unknown }).client,
          (record as { source?: unknown }).source,
          (record as { piCapture?: unknown }).piCapture,
        ),
      )
      .find(Boolean) ?? null;
  return withOptionalScopeMeta(
    result,
    resolvedCwd ?? fallbackActualCwd,
    resolvedAgent ?? fallbackActualAgent ?? (sourceId ? 'pi' : 'proxy'),
  );
}

export function mergeSessionCostTotals(
  left: SessionCostTotal,
  right: SessionCostTotal,
): SessionCostTotal {
  const modelUsage = new Map<string, ModelUsage>();
  for (const item of [...(left.modelUsage ?? []), ...(right.modelUsage ?? [])]) {
    const key = JSON.stringify([item.day, item.provider, item.model]);
    const bucket = modelUsage.get(key);
    if (bucket) {
      bucket.tokens += item.tokens;
      bucket.tokenCount += item.tokenCount;
      bucket.amount += item.amount;
      bucket.costCount += item.costCount;
      bucket.count += item.count;
    } else {
      modelUsage.set(key, { ...item });
    }
  }
  const mergedCwd = normalizeOptionalCwd(left.cwd) ?? normalizeOptionalCwd(right.cwd);
  const mergedAgent = normalizeOptionalAgent(left.agent) ?? normalizeOptionalAgent(right.agent);
  return {
    amount: left.amount + right.amount,
    covered: left.covered + right.covered,
    count: left.count + right.count,
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    cachedTokens: left.cachedTokens + right.cachedTokens,
    pairedInputTokens: left.pairedInputTokens + right.pairedInputTokens,
    inputCount: left.inputCount + right.inputCount,
    outputCount: left.outputCount + right.outputCount,
    totalCount: left.totalCount + right.totalCount,
    cachedCount: left.cachedCount + right.cachedCount,
    modelUsage: [...modelUsage.values()].sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model),
    ),
    ...(mergedCwd !== null ? { cwd: mergedCwd } : {}),
    ...(mergedAgent !== null ? { agent: mergedAgent } : {}),
  };
}

export function snapshotSessionRecordsCostTotal(
  ctx: StorageCostContext,
  sessionId: string,
  sourceId: string | null,
  recordIds: ReadonlySet<string>,
  providedHistory?: Array<Record<string, unknown>>,
): SessionCostTotal {
  const cwds = loadScopeCwdMap(ctx);
  const archivedHistory = loadArchivedHistory(ctx, cwds).coverage;
  const actual = ctx
    .list([sessionId], !ctx.deferCostWrites, undefined, false, true)
    .filter((record) => recordIds.has(String(record.id)))
    .map((record) => ({
      ...record.summary,
      branchId: record.branchId,
      createdAt: record.createdAt,
    }))
    .filter((record) => !isArchivedPiHistoryRecord(record, archivedHistory));
  let history: Array<Record<string, unknown>> = providedHistory ?? [];
  if (!providedHistory && sourceId) {
    try {
      history = listPiCostRecords(ctx, sourceId);
    } catch {
      history = [];
    }
  }
  const fallbackActualCwd =
    actual.map((record) => normalizeOptionalCwd((record as { cwd?: unknown }).cwd)).find(Boolean) ??
    null;
  const agents = createLazyScopeAgentResolver(ctx);
  const scopeKey = sourceId ? `source:${sourceId}` : `session:${sessionId}`;
  return withOptionalScopeMeta(
    summarizeCostRecords(reconcileSessionRecords(history, actual)),
    cwds.resolve(scopeKey, sessionId, sourceId) ?? fallbackActualCwd,
    agents.resolve(scopeKey, sessionId, sourceId),
  );
}

function* sessionCostTotalsSteps(
  ctx: StorageCostContext,
  preparedOnly = false,
  workspace?: string,
  agent?: HomeSessionAgentKind,
): Generator<void, SessionCostTotal[], void> {
  const scopedWorkspace = workspace;
  const scopedAgent = agent;
  const isNoWorkspace = scopedWorkspace === noWorkspaceFilter;
  const startRevision = ctx.getOverviewRevision();
  const sources = sessionCostSources(ctx);
  type Captures = RecordSummary[];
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
  const cwds = loadScopeCwdMap(ctx);
  const agents = loadScopeAgentMap(ctx);
  yield;
  const archivedState = loadArchivedHistory(ctx, cwds, agents);
  const archivedHistory = archivedState.coverage;
  const deletedCostTotals = archivedState.totals;
  yield;
  const coverageFingerprint = (sourceId: string | undefined): string =>
    sourceId ? historyCoverageFingerprint(archivedHistory.get(sourceId)) : '';
  const filterArchivedHistory = (
    sourceId: string,
    history: Array<Record<string, unknown>>,
  ): Array<Record<string, unknown>> => {
    const coverage = archivedHistory.get(sourceId);
    if (coverage === undefined) return history;
    if (coverage === null) return [];
    return history.filter((record) => !coverage.has(piHistoryRecordKey(record)));
  };
  // Records held by a Loom recycle-bin snapshot stay in the database for restore, but active
  // scopes only count requests that are not hidden by any snapshot. The deleted snapshot itself
  // contributes the hidden records' costs, so requests added after a snapshot remain visible.
  const capturedHidden = new Set(capturedTrashRecordIds(ctx.db));
  const capturedHiddenArg = JSON.stringify([...capturedHidden]);
  const visibleCaptureCheck = ctx.db.prepare(
    `SELECT 1 AS present FROM records WHERE session_id=?
      AND id NOT IN (SELECT value FROM json_each(?)) LIMIT 1`,
  );
  const visibleCaptureCache = new Map<string, boolean>();
  const hasVisibleCaptures = (session: string) => {
    if (capturedHidden.size === 0) return true;
    const cached = visibleCaptureCache.get(session);
    if (cached !== undefined) return cached;
    const visible = Boolean(visibleCaptureCheck.get(session, capturedHiddenArg));
    visibleCaptureCache.set(session, visible);
    return visible;
  };
  const filterCaptured = (_session: string, records: Captures): Captures =>
    capturedHidden.size
      ? records.filter((record) => !capturedHidden.has(String(record.id)))
      : records;
  const unscoped = ctx.db
    .prepare('SELECT 1 AS present FROM records WHERE session_id IS NULL LIMIT 1')
    .get();
  if (unscoped) {
    const captures = ctx.list(undefined, !ctx.deferCostWrites);
    const grouped = new Map<string, Captures>();
    for (const record of captures) {
      const id = record.sessionId ?? `request:${record.id}`;
      const bucket = grouped.get(id) ?? [];
      bucket.push(record);
      grouped.set(id, bucket);
    }
    for (const [session, records] of grouped) {
      recordSessions.add(session);
      const visibleCaptures = filterCaptured(session, records);
      if (!visibleCaptures.length) continue;
      const matching = sourcesBySession.get(session) ?? [];
      if (matching.length === 1 && matching[0]?.hidden) continue;
      scopes.push({
        scope: `session:${session}`,
        source: matching.length === 1 ? matching[0] : undefined,
        session: null,
        captures: visibleCaptures,
      });
    }
  } else {
    // Narrow index-only enumeration: one row per session instead of every capture row, so the
    // scope list is known before any transaction is opened.
    const rows = ctx.db
      .prepare(`SELECT session_id AS session, MAX(created_at) AS latest FROM records
        WHERE session_id IS NOT NULL GROUP BY session_id ORDER BY latest DESC, session_id`)
      .all();
    yield;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row) continue;
      const session = String(row.session);
      recordSessions.add(session);
      if (!hasVisibleCaptures(session)) continue;
      const matching = sourcesBySession.get(session) ?? [];
      if (matching.length === 1 && matching[0]?.hidden) continue;
      scopes.push({
        scope: `session:${session}`,
        source: matching.length === 1 ? matching[0] : undefined,
        session,
        captures: undefined,
      });
      if (capturedHidden.size > 0 && (i + 1) % 128 === 0) yield;
    }
  }
  yield;
  for (const source of sources) {
    const session = String(source.sessionId);
    if (source.hidden && sourcesBySession.get(session)?.length === 1) continue;
    if (
      sourcesBySession.get(session)?.length === 1 &&
      recordSessions.has(session) &&
      hasVisibleCaptures(session)
    )
      continue;
    scopes.push({
      scope: `source:${String(source.id)}`,
      source,
      session: null,
      captures: [],
    });
  }
  const readCache = ctx.db.prepare(
    'SELECT fingerprint, summary FROM session_cost_totals WHERE scope = ?',
  );
  const readCachedTotal = <T>(summary: unknown): T | null => {
    try {
      return JSON.parse(String(summary)) as T;
    } catch {
      return null;
    }
  };
  const writeCache =
    ctx.db.prepare(`INSERT INTO session_cost_totals (scope,fingerprint,summary,revision)
      VALUES (?,?,?,?)
      ON CONFLICT(scope) DO UPDATE SET fingerprint=excluded.fingerprint,summary=excluded.summary,
      revision=excluded.revision`);
  const toActual = (record: Captures[number]) => ({
    ...record.summary,
    branchId: record.branchId,
    createdAt: record.createdAt,
  });
  const cloneSources = cloneParticipantSources(sources);
  const cloneIds = new Set(cloneSources.map((source) => String(source.id)));
  const cloneScopes: typeof scopes = [];
  const regularScopes: typeof scopes = [];
  const scopeRelevant = (item: (typeof scopes)[number]): boolean => {
    const source = item.source;
    const sessionId =
      item.session ??
      (source
        ? String(source.sessionId)
        : item.scope.startsWith('session:')
          ? item.scope.slice('session:'.length)
          : null);
    const sourceId = source ? String(source.id) : null;
    if (scopedAgent !== undefined) {
      const resolvedAgent = source ? 'pi' : agents.resolve(item.scope, sessionId, sourceId);
      if (resolvedAgent !== scopedAgent) return false;
    }
    if (scopedWorkspace === undefined) return true;
    const cwd = cwds.resolve(item.scope, sessionId, sourceId);
    if (cwd === null) {
      if (isNoWorkspace) return true;
      return !cwds.isKnownNull?.(item.scope, sessionId, sourceId);
    }
    return isNoWorkspace ? false : cwd === scopedWorkspace;
  };
  for (const item of scopes) {
    if (item.source && cloneIds.has(String(item.source.id))) {
      if (scopedAgent === undefined || scopedAgent === 'pi') cloneScopes.push(item);
    } else if (scopeRelevant(item)) {
      regularScopes.push(item);
    }
  }
  const totals: SessionCostTotal[] = [];
  if (cloneSources.length && (scopedAgent === undefined || scopedAgent === 'pi')) {
    const groupFingerprint = cloneGroupFingerprint(ctx, sources, cloneSources, archivedHistory);
    const cached = readCache.get('clones:group');
    const cachedTotals =
      cached?.fingerprint === groupFingerprint
        ? readCachedTotal<SessionCostTotal[]>(cached.summary)
        : null;
    if (Array.isArray(cachedTotals)) {
      for (let i = 0; i < cachedTotals.length; i++) {
        const entry = cachedTotals[i];
        if (!entry) continue;
        const scopeItem = cloneScopes[i];
        const resolved = scopeItem
          ? cwds.resolve(
              scopeItem.scope,
              scopeItem.session ?? (scopeItem.source ? String(scopeItem.source.sessionId) : null),
              scopeItem.source ? String(scopeItem.source.id) : null,
            )
          : normalizeOptionalCwd(entry.cwd);
        totals.push(withOptionalScopeMeta(entry, resolved, 'pi'));
      }
      yield;
    } else {
      const historyBySource: ReturnType<typeof listPiCostRecords>[] = [];
      for (const source of cloneSources) {
        historyBySource.push(
          filterArchivedHistory(
            String(source.id),
            listPiCostRecords(ctx, String(source.id), undefined, preparedOnly),
          ),
        );
        yield;
      }
      // Clone files contain all branches, including replies no longer on the parent's current branch.
      const identityBySource = cloneSources.map((source) => {
        const id = String(source.id);
        const cachedIdentity = ctx.state.cloneIdentities.get(id);
        const expectedRevision = safeSessionRevision(ctx, String(source.sessionId));
        if (
          !cachedIdentity ||
          cachedIdentity.generation !== source.generation ||
          cachedIdentity.offset !== source.offset ||
          cachedIdentity.sessionRevision !== expectedRevision
        ) {
          if (preparedOnly) throw new Error('Pi cost preparation expired');
          prepareSessionCostSource(ctx, id, true);
        }
        return ctx.state.cloneIdentities.get(id)?.records ?? [];
      });
      const cloned = yield* reconcileClonedHistorySteps(
        cloneSources.map((source, index) => ({
          path: String(source.path),
          ...(typeof source.parentPath === 'string' ? { parentPath: source.parentPath } : {}),
          records: identityBySource[index] ?? [],
        })),
      );
      const responseKeys = new Map<string, string | null>();
      for (let index = 0; index < cloneSources.length; index++) {
        const keysByRecord = new Map(
          (cloned[index] ?? []).map((entry) => [
            JSON.stringify([entry.id, entry.contentHash]),
            entry.globalKey,
          ]),
        );
        for (const record of identityBySource[index] ?? []) {
          if (!record.responseId) continue;
          const globalKey = keysByRecord.get(JSON.stringify([record.id, record.contentHash]));
          if (globalKey === undefined) continue;
          const existing = responseKeys.get(record.responseId);
          if (existing === undefined) responseKeys.set(record.responseId, globalKey);
          else if (existing !== globalKey) responseKeys.set(record.responseId, null);
        }
      }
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
            for (const record of ctx.list(sessions, !ctx.deferCostWrites)) {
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
        if (item.session !== null) records = filterCaptured(item.session, records);
        const index = source ? indexById.get(String(source.id)) : undefined;
        const history = index === undefined ? [] : (historyBySource[index] ?? []);
        const keys = new Map(
          (index === undefined ? [] : (cloned[index] ?? [])).map((entry) => [
            JSON.stringify([entry.id, entry.contentHash]),
            entry.globalKey,
          ]),
        );
        const actual = records
          .map(toActual)
          .filter((record) => !isArchivedPiHistoryRecord(record, archivedHistory));
        const matched = reconcileSessionRecords(history, actual);
        const unique = matched.filter((record) => {
          const identity = cloneRecordIdentity(record as Record<string, unknown>);
          const responseId = (record as Record<string, unknown>).responseId;
          const keyByIdentity = identity
            ? keys.get(JSON.stringify([identity.id, identity.contentHash]))
            : undefined;
          const keyByResponse =
            typeof responseId === 'string' && responseId
              ? responseKeys.has(responseId)
                ? (responseKeys.get(responseId) ?? undefined)
                : `response:${responseId}`
              : undefined;
          const key = keyByIdentity ?? keyByResponse;
          if (!key) return true;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        cloneTotals.push(
          withOptionalScopeMeta(
            summarizeCostRecords(unique),
            cwds.resolve(
              item.scope,
              item.session ?? (source ? String(source.sessionId) : null),
              source ? String(source.id) : null,
            ),
            'pi',
          ),
        );
        yield;
      }
      if (scopedWorkspace === undefined && scopedAgent === undefined)
        writeCache.run('clones:group', groupFingerprint, JSON.stringify(cloneTotals), '');
      totals.push(...cloneTotals);
    }
  }
  for (const item of regularScopes) {
    const { scope, source } = item;
    const scopeSessionId =
      item.session ??
      (source
        ? String(source.sessionId)
        : scope.startsWith('session:')
          ? scope.slice('session:'.length)
          : null);
    const scopeSourceId = source ? String(source.id) : null;
    const scopeCwd = cwds.resolve(scope, scopeSessionId, scopeSourceId);
    const scopeAgent = source ? 'pi' : agents.resolve(scope, scopeSessionId, scopeSourceId);
    let records = item.captures;
    let fingerprint: string | undefined;
    if (records === undefined) {
      // Session captures are read only when this scope's cache is stale. The revision is bumped
      // by triggers on records, sources, hidden flags and cost rows for this session.
      fingerprint = createHash('sha256')
        .update(
          JSON.stringify([
            getSessionTotalsVersion(),
            source?.id,
            source?.generation,
            source?.offset,
            coverageFingerprint(source ? String(source.id) : undefined),
            ctx.home().revision(item.session as string),
          ]),
        )
        .digest('hex');
      const cached = readCache.get(scope);
      const cachedTotal =
        cached?.fingerprint === fingerprint
          ? readCachedTotal<SessionCostTotal>(cached.summary)
          : null;
      if (cachedTotal) {
        if (
          !(
            source &&
            archivedHistory.has(String(source.id)) &&
            cachedTotal.count === 0 &&
            cachedTotal.amount === 0
          )
        )
          totals.push(withOptionalScopeMeta(cachedTotal, scopeCwd, scopeAgent));
        yield;
        continue;
      }
      records = ctx.list([item.session as string], !ctx.deferCostWrites);
    }
    if (item.session !== null) records = filterCaptured(item.session, records);
    const actual = records
      .map(toActual)
      .filter((record) => !isArchivedPiHistoryRecord(record, archivedHistory));
    fingerprint ??= createHash('sha256')
      .update(
        JSON.stringify([
          getSessionTotalsVersion(),
          source?.id,
          source?.generation,
          source?.offset,
          coverageFingerprint(source ? String(source.id) : undefined),
          actual,
        ]),
      )
      .digest('hex');
    const cached = readCache.get(scope);
    const cachedTotal =
      cached?.fingerprint === fingerprint
        ? readCachedTotal<SessionCostTotal>(cached.summary)
        : null;
    if (cachedTotal) {
      if (
        !(
          source &&
          archivedHistory.has(String(source.id)) &&
          cachedTotal.count === 0 &&
          cachedTotal.amount === 0
        )
      )
        totals.push(withOptionalScopeMeta(cachedTotal, scopeCwd, scopeAgent));
      yield;
      continue;
    }
    const history = source
      ? listPiCostRecords(ctx, String(source.id), undefined, preparedOnly)
      : [];
    const matched = reconcileSessionRecords(
      source ? filterArchivedHistory(String(source.id), history) : history,
      actual,
    );
    const baseTotal = summarizeCostRecords(matched);
    const computedTotal =
      !source && item.session !== null
        ? agentFallbackCostTotal(ctx, item.session, baseTotal)
        : baseTotal;
    const fallbackActualCwd =
      actual
        .map((record) => normalizeOptionalCwd((record as { cwd?: unknown }).cwd))
        .find(Boolean) ?? null;
    const fallbackActualAgent =
      actual
        .map((record) =>
          agentFromRecordSummaryFields(
            (record as { client?: unknown }).client,
            (record as { source?: unknown }).source,
            (record as { piCapture?: unknown }).piCapture,
          ),
        )
        .find(Boolean) ?? null;
    const total: SessionCostTotal = withOptionalScopeMeta(
      computedTotal,
      scopeCwd ?? fallbackActualCwd,
      scopeAgent === 'proxy' && fallbackActualAgent ? fallbackActualAgent : scopeAgent,
    );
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
    if (scopedWorkspace === undefined && scopedAgent === undefined)
      writeCache.run(scope, fingerprint, JSON.stringify(total), revision);
    if (source && archivedHistory.has(String(source.id)) && total.count === 0 && total.amount === 0)
      continue;
    totals.push(total);
    yield;
  }
  // If a concurrent delete/purge moved records into deleted_session_costs while this generator
  // yielded across slices, re-read deleted_session_costs once so purged sessions are never dropped
  // from the resulting snapshot.
  const finalDeletedTotals =
    ctx.getOverviewRevision() !== startRevision
      ? loadArchivedHistory(ctx, loadScopeCwdMap(ctx), loadScopeAgentMap(ctx)).totals
      : deletedCostTotals;
  if (finalDeletedTotals.length) totals.push(...finalDeletedTotals);
  if (scopedWorkspace === undefined && scopedAgent === undefined) return totals;
  return totals.filter((total) => {
    if (scopedWorkspace !== undefined) {
      const cwd = normalizeOptionalCwd(total.cwd);
      const matchesCwd = isNoWorkspace ? cwd === null : cwd === scopedWorkspace;
      if (!matchesCwd) return false;
    }
    if (scopedAgent !== undefined) {
      const totalAgent = normalizeOptionalAgent(total.agent) ?? 'proxy';
      if (totalAgent !== scopedAgent) return false;
    }
    return true;
  });
}
