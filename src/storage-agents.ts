import type { DatabaseSync } from 'node:sqlite';
import type { AgentArtifactKind, AgentSourceModelUsage, CanonicalTurn } from './agent-history.ts';
import { type KnownAgentId, parseAgentId } from './agent-registry.ts';
import { snapshotCapturedReply } from './cost.ts';
import type { CostRecord } from './cost-summary.ts';
import { samePiRecordedReply, sameRecordedReplyMessages } from './pi-reconstructed.ts';
import { compactSummaryForStorage, projectRecordResponse } from './storage-codec.ts';
import {
  deleteRecordIds,
  releaseRecordBodies,
  type StorageRequestContext,
} from './storage-requests.ts';
import { completePiReplySql, object, type RecordBodies } from './storage-types.ts';

export interface AgentSourceRow {
  id: string;
  agent: KnownAgentId;
  sessionId: string;
  path: string;
  dir: string;
  root: string;
  backend: string;
  artifactKind: AgentArtifactKind;
  identity: string;
  size: number;
  mtimeMs: number;
  status: 'available' | 'missing' | 'cleaned';
  cwd: string | null;
  sessionName: string | null;
  firstUser: string | null;
  origin: string | null;
  parentSession: string | null;
  lastModel: string | null;
  lastProvider: string | null;
  updatedAt: string | null;
  replies: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  truncated: boolean;
  warnings: string[];
  modelUsage?: AgentSourceModelUsage[] | null;
}

export interface AgentSyncFailure {
  root: string;
  path?: string;
  error?: string;
  status?: 'failed';
  failedAt?: string;
}

export interface AgentSyncState {
  phase: string;
  completed: number;
  total?: number;
  failed: number;
  error: string | null;
  failures?: AgentSyncFailure[];
}

export interface UpsertAgentSourceInput {
  id: string;
  agent: KnownAgentId;
  sessionId: string;
  path: string;
  dir: string;
  root: string;
  backend: string;
  artifactKind: AgentArtifactKind;
  identity: string;
  size: number;
  mtimeMs: number;
  cwd: string | null;
  sessionName: string | null;
  firstUser: string | null;
  origin: string | null;
  parentSession: string | null;
  lastModel: string | null;
  lastProvider: string | null;
  updatedAt: string | null;
  replies: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  truncated: boolean;
  warnings: string[];
  modelUsage?: AgentSourceModelUsage[] | null;
}

export function agentSourceIdentityMatches(
  agent: KnownAgentId,
  storedIdentity: string,
  currentIdentity: string,
): boolean {
  return (
    storedIdentity === currentIdentity ||
    (agent === 'antigravity' && storedIdentity.startsWith(`${currentIdentity}:cwd=`))
  );
}

export type AgentImportOutcome = 'imported' | 'unchanged' | 'captured' | 'reconciled';

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => row.name === column);
}

function parseWarnings(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

function parseModelUsage(raw: unknown): AgentSourceModelUsage[] | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const out: AgentSourceModelUsage[] = [];
    for (const item of parsed) {
      const entry = object(item);
      const model = typeof entry.model === 'string' ? entry.model.trim() : '';
      if (!model) continue;
      const num = (value: unknown) =>
        typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
      const calls =
        typeof entry.calls === 'number' && Number.isFinite(entry.calls) && entry.calls >= 0
          ? Math.trunc(entry.calls)
          : undefined;
      out.push({
        model,
        ...(typeof entry.provider === 'string' && entry.provider.trim()
          ? { provider: entry.provider.trim() }
          : {}),
        inputTokens: num(entry.inputTokens),
        outputTokens: num(entry.outputTokens),
        cacheReadTokens: num(entry.cacheReadTokens),
        cacheWriteTokens: num(entry.cacheWriteTokens),
        ...(calls !== undefined ? { calls } : {}),
        ...(typeof entry.updatedAt === 'string' && entry.updatedAt.trim()
          ? { updatedAt: entry.updatedAt.trim() }
          : {}),
      });
    }
    return out;
  } catch {
    return null;
  }
}

function mapAgentSourceRow(row: Record<string, unknown>): AgentSourceRow {
  const rawStatus = String(row.status ?? 'available');
  const status: AgentSourceRow['status'] =
    rawStatus === 'missing' || rawStatus === 'cleaned' ? rawStatus : 'available';
  const agent = parseAgentId(row.agent) ?? 'dsh';
  const artifactKind: AgentArtifactKind = row.artifact_kind === 'dir' ? 'dir' : 'file';
  return {
    id: String(row.id),
    agent,
    sessionId: String(row.session_id),
    path: String(row.path),
    dir: String(row.dir),
    root: String(row.root),
    backend: String(row.backend ?? 'jsonl'),
    artifactKind,
    identity: String(row.identity),
    size: Number(row.size ?? 0),
    mtimeMs: Number(row.mtime_ms ?? 0),
    status,
    cwd: row.cwd == null ? null : String(row.cwd),
    sessionName: row.session_name == null ? null : String(row.session_name),
    firstUser: row.first_user == null ? null : String(row.first_user),
    origin: row.origin == null ? null : String(row.origin),
    parentSession: row.parent_session == null ? null : String(row.parent_session),
    lastModel: row.last_model == null ? null : String(row.last_model),
    lastProvider: row.last_provider == null ? null : String(row.last_provider),
    updatedAt: row.updated_at == null ? null : String(row.updated_at),
    replies: Number(row.replies ?? 0),
    inputTokens: row.input_tokens == null ? null : Number(row.input_tokens),
    outputTokens: row.output_tokens == null ? null : Number(row.output_tokens),
    cacheReadTokens: row.cache_read_tokens == null ? null : Number(row.cache_read_tokens),
    cacheWriteTokens: row.cache_write_tokens == null ? null : Number(row.cache_write_tokens),
    totalTokens: row.total_tokens == null ? null : Number(row.total_tokens),
    truncated: Number(row.truncated ?? 0) === 1,
    warnings: parseWarnings(row.warnings),
    modelUsage: parseModelUsage(row.model_usage),
  };
}

export function listAgentSources(
  db: DatabaseSync,
  options: {
    agent?: KnownAgentId;
    includeCleaned?: boolean;
    sessionIds?: readonly string[];
  } = {},
): AgentSourceRow[] {
  if (!hasTable(db, 'agent_sources')) return [];
  const clauses: string[] = [];
  const params: string[] = [];
  if (options.agent) {
    clauses.push('agent = ?');
    params.push(options.agent);
  }
  if (!options.includeCleaned) {
    clauses.push("status <> 'cleaned'");
  }
  if (options.sessionIds && options.sessionIds.length > 0) {
    clauses.push('session_id IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify([...options.sessionIds]));
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT * FROM agent_sources ${where} ORDER BY COALESCE(updated_at, '') DESC, id ASC`)
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map(mapAgentSourceRow);
}

export function getAgentSyncState(db: DatabaseSync, agent: KnownAgentId): AgentSyncState {
  if (!hasTable(db, 'agent_sync_state')) {
    return { phase: 'idle', completed: 0, failed: 0, error: null, failures: [] };
  }
  const row = db
    .prepare(
      'SELECT phase, completed, failed, error, failures FROM agent_sync_state WHERE agent = ?',
    )
    .get(agent) as Record<string, unknown> | undefined;
  if (!row) {
    return { phase: 'idle', completed: 0, failed: 0, error: null, failures: [] };
  }
  let failures: AgentSyncFailure[] = [];
  if (typeof row.failures === 'string' && row.failures) {
    try {
      const parsed = JSON.parse(row.failures);
      if (Array.isArray(parsed)) failures = parsed as AgentSyncFailure[];
    } catch {
      failures = [];
    }
  }
  return {
    phase: String(row.phase ?? 'idle'),
    completed: Number(row.completed ?? 0),
    failed: Number(row.failed ?? 0),
    error: row.error == null ? null : String(row.error),
    failures,
  };
}

export function setAgentSyncState(
  db: DatabaseSync,
  agent: KnownAgentId,
  state: AgentSyncState,
  transaction: <T>(fn: () => T) => T,
): void {
  if (!hasTable(db, 'agent_sync_state')) return;
  transaction(() => {
    db.prepare(
      `INSERT INTO agent_sync_state(agent, phase, completed, failed, error, failures)
        VALUES(?, ?, ?, ?, ?, ?)
        ON CONFLICT(agent) DO UPDATE SET
          phase=excluded.phase,
          completed=excluded.completed,
          failed=excluded.failed,
          error=excluded.error,
          failures=excluded.failures`,
    ).run(
      agent,
      state.phase,
      state.completed,
      state.failed,
      state.error,
      JSON.stringify(state.failures ?? []),
    );
  });
}

export function allowCleanedAgentSession(
  ctx: StorageRequestContext,
  agent: KnownAgentId,
  sessionId: string,
): void {
  ctx.transaction(() => {
    if (hasTable(ctx.db, 'agent_cleaned_sessions')) {
      ctx.db
        .prepare('DELETE FROM agent_cleaned_sessions WHERE agent = ? AND session_id = ?')
        .run(agent, sessionId);
    }
    if (hasTable(ctx.db, 'agent_sources')) {
      ctx.db
        .prepare(
          "DELETE FROM agent_sources WHERE agent = ? AND session_id = ? AND status = 'cleaned'",
        )
        .run(agent, sessionId);
    }
    if (agent === 'dsh' && hasTable(ctx.db, 'dsh_cleaned_sessions')) {
      ctx.db.prepare('DELETE FROM dsh_cleaned_sessions WHERE session_id = ?').run(sessionId);
    }
  });
}

/**
 * Upsert one local agent disk source row.
 * If the session was previously cleaned via Loom Trash and the underlying file has not changed
 * since deletion, returns `'skipped-cleaned'` without resurrecting it.
 * If the file grew or changed (e.g., reopened in the agent or restored from Trash), clears the
 * cleaned marker and accepts the updated source.
 */
export function upsertAgentSource(
  ctx: StorageRequestContext,
  input: UpsertAgentSourceInput,
): 'ready' | 'skipped-cleaned' {
  let outcome: 'ready' | 'skipped-cleaned' = 'ready';
  ctx.transaction(() => {
    const sameCleanedSourceRows = (
      ctx.db
        .prepare(
          `SELECT id, identity FROM agent_sources
           WHERE agent = ? AND session_id = ? AND status = 'cleaned'
             AND size = ? AND ABS(mtime_ms - ?) < 1`,
        )
        .all(input.agent, input.sessionId, input.size, input.mtimeMs) as Array<{
        id?: unknown;
        identity?: unknown;
      }>
    ).filter((row) =>
      agentSourceIdentityMatches(input.agent, String(row.identity ?? ''), input.identity),
    );
    if (sameCleanedSourceRows.length > 0) {
      if (input.agent === 'antigravity' && input.cwd !== null) {
        const update = ctx.db.prepare(
          "UPDATE agent_sources SET cwd = ? WHERE id = ? AND status = 'cleaned'",
        );
        for (const row of sameCleanedSourceRows) {
          if (row.id != null) update.run(input.cwd, String(row.id));
        }
      }
      outcome = 'skipped-cleaned';
      return;
    }
    if (hasTable(ctx.db, 'agent_cleaned_sessions')) {
      const cleaned = ctx.db
        .prepare(
          'SELECT cleaned_identity, cleaned_size, cleaned_mtime_ms FROM agent_cleaned_sessions WHERE agent = ? AND session_id = ?',
        )
        .get(input.agent, input.sessionId) as
        | {
            cleaned_identity?: unknown;
            cleaned_size?: unknown;
            cleaned_mtime_ms?: unknown;
          }
        | undefined;
      if (cleaned) {
        const cleanedIdentity =
          cleaned.cleaned_identity == null ? null : String(cleaned.cleaned_identity);
        const sameFence =
          cleanedIdentity !== null &&
          agentSourceIdentityMatches(input.agent, cleanedIdentity, input.identity) &&
          cleaned.cleaned_size != null &&
          Number(cleaned.cleaned_size) === input.size &&
          cleaned.cleaned_mtime_ms != null &&
          Math.abs(Number(cleaned.cleaned_mtime_ms) - input.mtimeMs) < 1;
        if (sameFence) {
          outcome = 'skipped-cleaned';
          return;
        }
        ctx.db
          .prepare('DELETE FROM agent_cleaned_sessions WHERE agent = ? AND session_id = ?')
          .run(input.agent, input.sessionId);
        if (input.agent === 'dsh' && hasTable(ctx.db, 'dsh_cleaned_sessions')) {
          ctx.db
            .prepare('DELETE FROM dsh_cleaned_sessions WHERE session_id = ?')
            .run(input.sessionId);
        }
      }
    }

    const hasModelUsageColumn = hasColumn(ctx.db, 'agent_sources', 'model_usage');
    const serializedModelUsage =
      input.modelUsage === undefined || input.modelUsage === null
        ? null
        : JSON.stringify(input.modelUsage);
    if (hasModelUsageColumn) {
      ctx.db
        .prepare(
          `INSERT INTO agent_sources (
            id, agent, session_id, path, dir, root, backend, artifact_kind, identity, size, mtime_ms,
            status, cwd, session_name, first_user, origin, parent_session, last_model, last_provider,
            updated_at, replies, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
            total_tokens, truncated, warnings, model_usage
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            agent=excluded.agent,
            session_id=excluded.session_id,
            path=excluded.path,
            dir=excluded.dir,
            root=excluded.root,
            backend=excluded.backend,
            artifact_kind=excluded.artifact_kind,
            identity=excluded.identity,
            size=excluded.size,
            mtime_ms=excluded.mtime_ms,
            status='available',
            cwd=excluded.cwd,
            session_name=excluded.session_name,
            first_user=excluded.first_user,
            origin=excluded.origin,
            parent_session=excluded.parent_session,
            last_model=excluded.last_model,
            last_provider=excluded.last_provider,
            updated_at=excluded.updated_at,
            replies=excluded.replies,
            input_tokens=excluded.input_tokens,
            output_tokens=excluded.output_tokens,
            cache_read_tokens=excluded.cache_read_tokens,
            cache_write_tokens=excluded.cache_write_tokens,
            total_tokens=excluded.total_tokens,
            truncated=excluded.truncated,
            warnings=excluded.warnings,
            model_usage=excluded.model_usage`,
        )
        .run(
          input.id,
          input.agent,
          input.sessionId,
          input.path,
          input.dir,
          input.root,
          input.backend,
          input.artifactKind,
          input.identity,
          input.size,
          input.mtimeMs,
          input.cwd,
          input.sessionName,
          input.firstUser,
          input.origin,
          input.parentSession,
          input.lastModel,
          input.lastProvider,
          input.updatedAt,
          input.replies,
          input.inputTokens,
          input.outputTokens,
          input.cacheReadTokens,
          input.cacheWriteTokens,
          input.totalTokens,
          input.truncated ? 1 : 0,
          JSON.stringify(input.warnings),
          serializedModelUsage,
        );
    } else {
      ctx.db
        .prepare(
          `INSERT INTO agent_sources (
            id, agent, session_id, path, dir, root, backend, artifact_kind, identity, size, mtime_ms,
            status, cwd, session_name, first_user, origin, parent_session, last_model, last_provider,
            updated_at, replies, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
            total_tokens, truncated, warnings
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            agent=excluded.agent,
            session_id=excluded.session_id,
            path=excluded.path,
            dir=excluded.dir,
            root=excluded.root,
            backend=excluded.backend,
            artifact_kind=excluded.artifact_kind,
            identity=excluded.identity,
            size=excluded.size,
            mtime_ms=excluded.mtime_ms,
            status='available',
            cwd=excluded.cwd,
            session_name=excluded.session_name,
            first_user=excluded.first_user,
            origin=excluded.origin,
            parent_session=excluded.parent_session,
            last_model=excluded.last_model,
            last_provider=excluded.last_provider,
            updated_at=excluded.updated_at,
            replies=excluded.replies,
            input_tokens=excluded.input_tokens,
            output_tokens=excluded.output_tokens,
            cache_read_tokens=excluded.cache_read_tokens,
            cache_write_tokens=excluded.cache_write_tokens,
            total_tokens=excluded.total_tokens,
            truncated=excluded.truncated,
            warnings=excluded.warnings`,
        )
        .run(
          input.id,
          input.agent,
          input.sessionId,
          input.path,
          input.dir,
          input.root,
          input.backend,
          input.artifactKind,
          input.identity,
          input.size,
          input.mtimeMs,
          input.cwd,
          input.sessionName,
          input.firstUser,
          input.origin,
          input.parentSession,
          input.lastModel,
          input.lastProvider,
          input.updatedAt,
          input.replies,
          input.inputTokens,
          input.outputTokens,
          input.cacheReadTokens,
          input.cacheWriteTokens,
          input.totalTokens,
          input.truncated ? 1 : 0,
          JSON.stringify(input.warnings),
        );
    }
  });
  return outcome;
}

function usageSignature(usageValue: unknown): string | null {
  const usage = object(usageValue);
  const details = object(usage.prompt_tokens_details);
  const intVal = (v: unknown): number | null =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
  const prompt = intVal(usage.prompt_tokens) ?? intVal(usage.input_tokens);
  const output = intVal(usage.completion_tokens) ?? intVal(usage.output_tokens);
  if (prompt === null || output === null) return null;
  const cached =
    intVal(details.cached_tokens) ??
    intVal(usage.prompt_cache_hit_tokens) ??
    intVal(usage.cache_read_input_tokens) ??
    intVal(usage.cached_read_tokens) ??
    intVal(usage.cached_tokens) ??
    0;
  return `${prompt}:${output}:${cached}`;
}

function buildAgentCostRecord(input: {
  model: string | null;
  provider: string | null;
  timestamp: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  hasInput: boolean;
  hasOutput: boolean;
  hasCacheRead: boolean;
  hasCacheWrite: boolean;
  fallbackTotalTokens?: number | null;
}): CostRecord | null {
  const promptTokens =
    input.hasInput || input.hasCacheRead || input.hasCacheWrite
      ? input.input + input.cacheRead + input.cacheWrite
      : null;
  if (promptTokens === null && !input.hasOutput) return null;
  if ((promptTokens ?? 0) === 0 && input.output === 0 && (input.fallbackTotalTokens ?? 0) === 0) {
    return null;
  }
  const usage: Record<string, unknown> = {
    ...(promptTokens !== null ? { prompt_tokens: promptTokens } : {}),
    ...(input.hasOutput ? { completion_tokens: input.output } : {}),
    ...(promptTokens !== null && input.hasOutput
      ? { total_tokens: promptTokens + input.output }
      : input.fallbackTotalTokens != null
        ? { total_tokens: input.fallbackTotalTokens }
        : {}),
    ...(input.hasCacheRead || input.hasCacheWrite
      ? {
          prompt_tokens_details: {
            ...(input.hasCacheRead ? { cached_tokens: input.cacheRead } : {}),
            ...(input.hasCacheWrite ? { cache_write_tokens: input.cacheWrite } : {}),
          },
        }
      : {}),
    ...(input.hasCacheRead ? { cached_tokens: input.cacheRead } : {}),
    ...(input.hasCacheWrite ? { cache_write_tokens: input.cacheWrite } : {}),
  };
  const cost = snapshotCapturedReply(input.model, usage, input.timestamp, input.provider);
  return {
    model: input.model,
    responseModel: input.model,
    provider: input.provider,
    createdAt: input.timestamp,
    complete: true,
    usage,
    cost,
  };
}

export interface AgentSessionModelSummary {
  model: string;
  provider: string | null;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  calls: number | null;
  cost: number | null;
  updatedAt: string | null;
}

export interface AgentSessionUsageSummary {
  agent: KnownAgentId;
  sourceId: string;
  backend: string;
  replies: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  cacheHitRate: number | null;
  cost: { amount: number; covered: number; count: number };
  models: AgentSessionModelSummary[];
}

/**
 * Build session-level fallback `CostRecord`s from an `agent_sources` row when a synced session
 * has session-level or per-model token totals (e.g., Hermes `state.db`) but no per-turn usage.
 */
export function agentSourceCostRecords(source: AgentSourceRow): CostRecord[] {
  if (source.status === 'cleaned') return [];
  const defaultTimestamp = source.updatedAt ?? new Date(0).toISOString();
  if (source.modelUsage && source.modelUsage.length > 0) {
    const records: CostRecord[] = [];
    for (const entry of source.modelUsage) {
      const record = buildAgentCostRecord({
        model: entry.model,
        provider: entry.provider ?? source.lastProvider,
        timestamp: entry.updatedAt ?? defaultTimestamp,
        input: entry.inputTokens,
        output: entry.outputTokens,
        cacheRead: entry.cacheReadTokens,
        cacheWrite: entry.cacheWriteTokens,
        hasInput: true,
        hasOutput: true,
        hasCacheRead: true,
        hasCacheWrite: true,
      });
      if (record) records.push(record);
    }
    if (records.length > 0) return records;
  }
  const single = agentSourceCostRecord(source);
  return single ? [single] : [];
}

/**
 * Build a session-level usage and per-model summary from an `agent_sources` row for Session Detail
 * fallback when per-turn `usage` is absent (e.g., Hermes offline `state.db` history).
 */
export function agentSourceSessionSummary(source: AgentSourceRow): AgentSessionUsageSummary | null {
  if (source.status === 'cleaned') return null;
  const defaultTimestamp = source.updatedAt ?? new Date(0).toISOString();
  if (source.modelUsage && source.modelUsage.length > 0) {
    const models: AgentSessionModelSummary[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let cacheWriteTokens = 0;
    let totalTokens = 0;
    let costAmount = 0;
    let costCovered = 0;
    for (const entry of source.modelUsage) {
      const record = buildAgentCostRecord({
        model: entry.model,
        provider: entry.provider ?? source.lastProvider,
        timestamp: entry.updatedAt ?? defaultTimestamp,
        input: entry.inputTokens,
        output: entry.outputTokens,
        cacheRead: entry.cacheReadTokens,
        cacheWrite: entry.cacheWriteTokens,
        hasInput: true,
        hasOutput: true,
        hasCacheRead: true,
        hasCacheWrite: true,
      });
      if (!record) continue;
      const promptTokens = entry.inputTokens + entry.cacheReadTokens + entry.cacheWriteTokens;
      const entryTotal = promptTokens + entry.outputTokens;
      const cacheHitRate =
        promptTokens > 0 && entry.cacheReadTokens <= promptTokens
          ? (entry.cacheReadTokens / promptTokens) * 100
          : null;
      const rawAmount = object(record.cost).amount;
      const amount =
        typeof rawAmount === 'number' && Number.isFinite(rawAmount) && rawAmount >= 0
          ? rawAmount
          : null;
      if (amount !== null) {
        costAmount += amount;
        costCovered++;
      }
      inputTokens += promptTokens;
      outputTokens += entry.outputTokens;
      cachedTokens += entry.cacheReadTokens;
      cacheWriteTokens += entry.cacheWriteTokens;
      totalTokens += entryTotal;
      models.push({
        model: entry.model,
        provider: entry.provider ?? source.lastProvider ?? null,
        inputTokens: promptTokens,
        outputTokens: entry.outputTokens,
        cachedTokens: entry.cacheReadTokens,
        cacheWriteTokens: entry.cacheWriteTokens,
        totalTokens: entryTotal,
        cacheHitRate,
        calls: entry.calls ?? null,
        cost: amount,
        updatedAt: entry.updatedAt ?? source.updatedAt ?? null,
      });
    }
    if (models.length > 0) {
      models.sort(
        (a, b) =>
          b.totalTokens - a.totalTokens ||
          b.inputTokens - a.inputTokens ||
          a.model.localeCompare(b.model),
      );
      return {
        agent: source.agent,
        sourceId: source.id,
        backend: source.backend,
        replies: source.replies,
        inputTokens,
        outputTokens,
        cachedTokens,
        cacheWriteTokens,
        totalTokens,
        cacheHitRate:
          inputTokens > 0 && cachedTokens <= inputTokens
            ? (cachedTokens / inputTokens) * 100
            : null,
        cost: { amount: costAmount, covered: costCovered, count: models.length },
        models,
      };
    }
  }

  const single = agentSourceCostRecord(source);
  if (!single) return null;
  const hasPrompt =
    source.inputTokens !== null ||
    source.cacheReadTokens !== null ||
    source.cacheWriteTokens !== null;
  const inputTokens = hasPrompt
    ? (source.inputTokens ?? 0) + (source.cacheReadTokens ?? 0) + (source.cacheWriteTokens ?? 0)
    : null;
  const outputTokens = source.outputTokens;
  const cachedTokens = source.cacheReadTokens;
  const cacheWriteTokens = source.cacheWriteTokens;
  const totalTokens =
    inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : source.totalTokens;
  const cacheHitRate =
    inputTokens !== null && inputTokens > 0 && cachedTokens !== null && cachedTokens <= inputTokens
      ? (cachedTokens / inputTokens) * 100
      : null;
  const rawAmount = object(single.cost).amount;
  const amount =
    typeof rawAmount === 'number' && Number.isFinite(rawAmount) && rawAmount >= 0
      ? rawAmount
      : null;
  const models: AgentSessionModelSummary[] =
    source.lastModel && (inputTokens !== null || outputTokens !== null)
      ? [
          {
            model: source.lastModel,
            provider: source.lastProvider ?? null,
            inputTokens: inputTokens ?? 0,
            outputTokens: outputTokens ?? 0,
            cachedTokens: cachedTokens ?? 0,
            cacheWriteTokens: cacheWriteTokens ?? 0,
            totalTokens: totalTokens ?? (inputTokens ?? 0) + (outputTokens ?? 0),
            cacheHitRate,
            calls: source.replies > 0 ? source.replies : null,
            cost: amount,
            updatedAt: source.updatedAt ?? null,
          },
        ]
      : [];
  return {
    agent: source.agent,
    sourceId: source.id,
    backend: source.backend,
    replies: source.replies,
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheWriteTokens,
    totalTokens,
    cacheHitRate,
    cost: { amount: amount ?? 0, covered: amount !== null ? 1 : 0, count: 1 },
    models,
  };
}

/**
 * Build a single session-level fallback `CostRecord` from an `agent_sources` row.
 */
export function agentSourceCostRecord(source: AgentSourceRow): CostRecord | null {
  if (source.status === 'cleaned') return null;
  return buildAgentCostRecord({
    model: source.lastModel,
    provider: source.lastProvider,
    timestamp: source.updatedAt ?? new Date(0).toISOString(),
    input: source.inputTokens ?? 0,
    output: source.outputTokens ?? 0,
    cacheRead: source.cacheReadTokens ?? 0,
    cacheWrite: source.cacheWriteTokens ?? 0,
    hasInput: source.inputTokens !== null,
    hasOutput: source.outputTokens !== null,
    hasCacheRead: source.cacheReadTokens !== null,
    hasCacheWrite: source.cacheWriteTokens !== null,
    fallbackTotalTokens: source.totalTokens,
  });
}

function matchesCapturedAgentTurn(
  ctx: StorageRequestContext,
  row: Record<string, unknown>,
  turn: CanonicalTurn,
): boolean {
  if (row.response == null) return false;
  try {
    const parsed = JSON.parse(ctx.content.read(Number(row.response)));
    if (samePiRecordedReply(parsed, turn.response)) return true;
    // Local SQLite stores like Hermes `state.db` lack per-message `response_model` and
    // `responseId`, so live captures often store a dated snapshot model while history falls back
    // to `sessions.model`. Match normalized assistant messages (including canonicalized tool args)
    // when neither responseId nor per-turn usage is available.
    if (
      turn.response.responseId === null &&
      turn.summary.usage === null &&
      sameRecordedReplyMessages(parsed, turn.response)
    ) {
      return true;
    }
  } catch {
    // Fall through to usage signature comparison.
  }
  const turnSig = usageSignature(turn.summary.usage);
  if (!turnSig) return false;
  let capturedUsage: unknown = null;
  if (typeof row.response_usage === 'string' && row.response_usage) {
    try {
      capturedUsage = JSON.parse(row.response_usage);
    } catch {
      capturedUsage = null;
    }
  }
  if (!capturedUsage && typeof row.summary === 'string') {
    try {
      capturedUsage = object(JSON.parse(row.summary)).usage;
    } catch {
      capturedUsage = null;
    }
  }
  return usageSignature(capturedUsage) === turnSig;
}

function existingContentHash(summary: Record<string, unknown>): string | null {
  const direct = object(summary.agentHistory).contentHash;
  if (typeof direct === 'string' && direct) return direct;
  const dsh = object(summary.dshHistory).contentHash;
  if (typeof dsh === 'string' && dsh) return dsh;
  return null;
}

/**
 * Find an unassigned live proxy capture (`session_id LIKE 'unassigned-%'`) tagged with the same
 * agent that corresponds to this disk turn, so `loom wrap` / `BASE_URL` captures seamlessly
 * merge into the synced session instead of leaving orphaned rows on the Home page.
 */
function findMatchingUnassignedCapture(
  ctx: StorageRequestContext,
  input: CanonicalTurn,
): { id: string; sessionId: string } | undefined {
  const responseId = input.response.responseId;
  if (responseId !== null) {
    const byId = ctx.db
      .prepare(
        `SELECT id, session_id FROM records
          WHERE session_id GLOB 'unassigned-*'
            AND COALESCE(json_extract(summary, '$.source'), '') NOT LIKE '%-history'
            AND json_extract(summary, '$.client') = ?
            AND json_extract(summary, '$.responseId') = ?
            AND ${completePiReplySql}
          LIMIT 1`,
      )
      .get(input.agent, responseId) as { id?: unknown; session_id?: unknown } | undefined;
    if (byId?.id && byId.session_id) {
      return { id: String(byId.id), sessionId: String(byId.session_id) };
    }
  }

  const createdMs = Date.parse(input.createdAt);
  if (Number.isFinite(createdMs)) {
    const lookbackMs =
      input.response.responseId === null && input.summary.usage === null ? 600_000 : 31_000;
    const lookbackSec = lookbackMs === 600_000 ? 600.0 : 30.0;
    const candidates = ctx.db
      .prepare(
        `SELECT id, session_id, response, response_usage, summary FROM records
          WHERE session_id GLOB 'unassigned-*'
            AND COALESCE(json_extract(summary, '$.source'), '') NOT LIKE '%-history'
            AND json_extract(summary, '$.client') = ?
            AND ${completePiReplySql}
            AND created_at BETWEEN ? AND ?
            AND (julianday(?) - julianday(created_at)) BETWEEN -30.0 / 86400 AND ? / 86400`,
      )
      .all(
        input.agent,
        new Date(createdMs - lookbackMs).toISOString(),
        new Date(createdMs + 31_000).toISOString(),
        input.createdAt,
        lookbackSec,
      ) as Array<Record<string, unknown>>;
    const matched = candidates.find((row) => matchesCapturedAgentTurn(ctx, row, input));
    if (matched?.id && matched.session_id) {
      return { id: String(matched.id), sessionId: String(matched.session_id) };
    }
  }
  return undefined;
}

type AgentImportBatchCache = {
  verifiedSources: Set<string>;
  sessionHasLiveCaptures: Map<string, boolean>;
  hasUnassignedLiveCaptures: boolean | undefined;
};

function sessionHasLiveCaptureRows(
  ctx: StorageRequestContext,
  sessionId: string,
  cache: AgentImportBatchCache,
): boolean {
  const cached = cache.sessionHasLiveCaptures.get(sessionId);
  if (cached !== undefined) return cached;
  const found = Boolean(
    ctx.db
      .prepare(
        `SELECT 1 FROM records
          WHERE session_id = ?
            AND COALESCE(json_extract(summary, '$.source'), '') NOT LIKE '%-history'
          LIMIT 1`,
      )
      .get(sessionId),
  );
  cache.sessionHasLiveCaptures.set(sessionId, found);
  return found;
}

function hasAnyUnassignedLiveCaptureRows(
  ctx: StorageRequestContext,
  cache: AgentImportBatchCache,
): boolean {
  if (cache.hasUnassignedLiveCaptures !== undefined) return cache.hasUnassignedLiveCaptures;
  const found = Boolean(
    ctx.db
      .prepare(
        `SELECT 1 FROM records
          WHERE session_id GLOB 'unassigned-*'
            AND COALESCE(json_extract(summary, '$.source'), '') NOT LIKE '%-history'
          LIMIT 1`,
      )
      .get(),
  );
  cache.hasUnassignedLiveCaptures = found;
  return found;
}

function importAgentRequestRow(
  ctx: StorageRequestContext,
  input: CanonicalTurn,
  units: Map<string, number>,
  replaced: RecordBodies[],
  cache: AgentImportBatchCache,
): AgentImportOutcome {
  const sourceKey = `${input.sourceId}\0${input.agent}\0${input.sessionId}`;
  if (!cache.verifiedSources.has(sourceKey)) {
    const source = ctx.db
      .prepare("SELECT agent, session_id FROM agent_sources WHERE id = ? AND status <> 'cleaned'")
      .get(input.sourceId) as { agent?: unknown; session_id?: unknown } | undefined;
    if (source?.session_id !== input.sessionId || source?.agent !== input.agent) {
      throw new Error('Agent request source identity mismatch');
    }
    cache.verifiedSources.add(sourceKey);
  }

  if (sessionHasLiveCaptureRows(ctx, input.sessionId, cache)) {
    const responseId = input.response.responseId;
    // 1. Exact responseId match against a complete real-time proxy capture already in this session.
    if (
      responseId !== null &&
      ctx.db
        .prepare(
          `SELECT 1 FROM records WHERE session_id = ?
            AND COALESCE(json_extract(summary, '$.source'), '') NOT LIKE '%-history'
            AND json_extract(summary, '$.responseId') = ?
            AND ${completePiReplySql} LIMIT 1`,
        )
        .get(input.sessionId, responseId)
    ) {
      return 'captured';
    }

    // 2. Time-window + reply/usage match against complete real-time proxy/SDK captures of this session.
    // Live captures timestamp request start (`started_at`), whereas disk history (e.g. Hermes SQLite)
    // writes assistant messages on completion — allow up to 10 minutes for slow reasoning/streaming
    // turns before the history timestamp, and 30 seconds after for clock/rounding jitter.
    const createdMs = Date.parse(input.createdAt);
    if (Number.isFinite(createdMs)) {
      const lookbackMs =
        input.response.responseId === null && input.summary.usage === null ? 600_000 : 31_000;
      const lookbackSec = lookbackMs === 600_000 ? 600.0 : 30.0;
      const candidates = ctx.db
        .prepare(
          `SELECT response, response_usage, summary FROM records
            WHERE session_id = ?
              AND COALESCE(json_extract(summary, '$.source'), '') NOT LIKE '%-history'
              AND ${completePiReplySql}
              AND created_at BETWEEN ? AND ?
              AND (julianday(?) - julianday(created_at)) BETWEEN -30.0 / 86400 AND ? / 86400`,
        )
        .all(
          input.sessionId,
          new Date(createdMs - lookbackMs).toISOString(),
          new Date(createdMs + 31_000).toISOString(),
          input.createdAt,
          lookbackSec,
        ) as Array<Record<string, unknown>>;
      if (candidates.some((row) => matchesCapturedAgentTurn(ctx, row, input))) {
        return 'captured';
      }
    }
  }

  // 3. Reconcile matching unassigned live proxy capture (`loom wrap` / BASE_URL without session header).
  const unassigned = hasAnyUnassignedLiveCaptureRows(ctx, cache)
    ? findMatchingUnassignedCapture(ctx, input)
    : undefined;
  if (unassigned) {
    ctx.db
      .prepare('UPDATE records SET session_id = ? WHERE id = ?')
      .run(input.sessionId, unassigned.id);
    cache.sessionHasLiveCaptures.set(input.sessionId, true);
    // The live capture now represents this turn: fence the deterministic reconstructed ID so
    // deleting the reconciled capture cannot let a later rescan resurrect it as history.
    ctx.db.prepare('INSERT OR IGNORE INTO deleted_requests(id) VALUES (?)').run(input.id);
    // Remove any previously reconstructed copy for this turn so we don't duplicate the reconciled live capture.
    const staleReconstructed = ctx.db
      .prepare(
        'SELECT summary, request, forwarded_request, response, raw_response FROM records WHERE id = ?',
      )
      .get(input.id) as (RecordBodies & { summary: string }) | undefined;
    if (staleReconstructed) {
      const staleSummary = object(JSON.parse(String(staleReconstructed.summary)));
      if (staleSummary.source === input.summary.source) {
        ctx.db.prepare('DELETE FROM records WHERE id = ?').run(input.id);
        replaced.push(staleReconstructed);
      }
    }
    ctx.db
      .prepare(
        "DELETE FROM session_cost_totals WHERE scope IN (?, ?) OR scope <> 'overview:snapshot'",
      )
      .run(`session:${unassigned.sessionId}`, `session:${input.sessionId}`);
    return 'reconciled';
  }

  // Respect explicit request deletions.
  if (ctx.db.prepare('SELECT 1 FROM deleted_requests WHERE id = ?').get(input.id)) {
    return 'unchanged';
  }

  const existing = ctx.db
    .prepare(
      'SELECT summary, request, forwarded_request, response, raw_response FROM records WHERE id = ?',
    )
    .get(input.id) as (RecordBodies & { summary: string }) | undefined;
  if (existing) {
    const summary = JSON.parse(String(existing.summary)) as Record<string, unknown>;
    if (summary.source !== input.summary.source) {
      throw new Error('Agent reconstruction record identity collision');
    }
    if (existingContentHash(summary) === input.contentHash) {
      return 'unchanged';
    }
  }

  const requestSnapshot = ctx.snapshot(
    input.request,
    `session:${input.sessionId}`,
    input.unitHashes,
    units,
  );
  const projection = projectRecordResponse(input.response);
  ctx.db
    .prepare(
      `INSERT INTO records (
        id, session_id, branch_id, created_at, status, error, summary,
        request, forwarded_request, response, raw_response, raw_shared,
        response_model, response_usage
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        created_at=excluded.created_at,
        status=excluded.status,
        error=excluded.error,
        summary=excluded.summary,
        request=excluded.request,
        forwarded_request=excluded.forwarded_request,
        response=excluded.response,
        raw_response=NULL,
        raw_shared=0,
        response_model=excluded.response_model,
        response_usage=excluded.response_usage`,
    )
    .run(
      input.id,
      input.sessionId,
      input.createdAt,
      input.status,
      input.response.upstreamError,
      compactSummaryForStorage(input.summary as Record<string, unknown>, projection.usage),
      requestSnapshot,
      requestSnapshot,
      ctx.content.put(JSON.stringify(input.response), { chunk: false }),
      projection.model,
      projection.usage,
    );

  if (existing) {
    ctx.db.prepare('DELETE FROM request_costs WHERE record_id = ?').run(input.id);
    replaced.push(existing);
  }

  const cost = snapshotCapturedReply(
    input.summary.responseModel,
    input.summary.usage,
    input.createdAt,
    typeof input.summary.provider === 'string' ? input.summary.provider : null,
  );
  if (cost) {
    ctx.db
      .prepare('INSERT OR IGNORE INTO request_costs(record_id, snapshot) VALUES (?, ?)')
      .run(input.id, JSON.stringify(cost));
  }
  return 'imported';
}

/**
 * Import a bounded batch (max 16) of reconstructed canonical agent turns in a single transaction so
 * live proxy writes are never starved by large historical sessions.
 */
export function importAgentRequests(
  ctx: StorageRequestContext,
  inputs: readonly CanonicalTurn[],
): AgentImportOutcome[] {
  if (inputs.length > 16) throw new Error('Agent request import batch exceeds 16 calls');
  if (!inputs.length) return [];
  const units = new Map<string, number>();
  const cache: AgentImportBatchCache = {
    verifiedSources: new Set(),
    sessionHasLiveCaptures: new Map(),
    hasUnassignedLiveCaptures: undefined,
  };
  const results = ctx.transaction(() => {
    const replaced: RecordBodies[] = [];
    const outcomes = inputs.map((input) =>
      importAgentRequestRow(ctx, input, units, replaced, cache),
    );
    releaseRecordBodies(ctx, replaced);
    return outcomes;
  });
  if (results.includes('imported') || results.includes('reconciled')) {
    ctx.clearOverviewSnapshot();
    ctx.bumpOverviewRevision();
  }
  return results;
}

export interface AntigravityProjectionPruneInput {
  sourceId: string;
  sessionId: string;
  keepRecordIds: readonly string[];
  summarySource?: string;
  sourceMarkerPath?: string;
}

/**
 * Remove stale agent-history projections from one completed rebuild of a known source, including
 * projections left under a previous root after that source moved. Legacy records without source
 * markers are kept, and a still-trashed snapshot protects its records only while its own source
 * has not been revived.
 */
export function pruneStaleAntigravityProjection(
  ctx: StorageRequestContext,
  input: AntigravityProjectionPruneInput,
): number {
  // An empty keep set is intentionally a no-op: a zero-reply or incomplete parse must never be
  // treated as authoritative proof that all previously imported Antigravity history disappeared.
  if (!hasTable(ctx.db, 'records') || !input.keepRecordIds.length) return 0;
  const keep = new Set(input.keepRecordIds);
  if (hasTable(ctx.db, 'session_trash') && hasColumn(ctx.db, 'session_trash', 'record_ids')) {
    // A trash row only owns hidden records while its source is still cleaned/missing. Once the
    // same source is revived with rewritten turns, its old projections are stale even though the
    // trash row remains restorable; do not let another kind or another source's row protect them.
    const source = hasTable(ctx.db, 'agent_sources')
      ? (ctx.db
          .prepare('SELECT status FROM agent_sources WHERE id = ? AND session_id = ? LIMIT 1')
          .get(input.sourceId, input.sessionId) as { status?: unknown } | undefined)
      : undefined;
    if (!source || String(source.status ?? '') !== 'available') {
      // Multi-root sessions store all trashed turn IDs in a single session_trash row keyed by one
      // preferred source_id, so protect every agent trash row for this session while this source
      // is not available.
      const trashRows = ctx.db
        .prepare(
          `SELECT record_ids FROM session_trash
            WHERE session_id = ?
              AND kind = 'agent'
              AND record_ids IS NOT NULL`,
        )
        .all(input.sessionId) as Array<{ record_ids: unknown }>;
      for (const row of trashRows) {
        try {
          const ids = JSON.parse(String(row.record_ids));
          if (Array.isArray(ids)) for (const id of ids) keep.add(String(id));
        } catch {
          // Ignore malformed legacy trash ownership rows.
        }
      }
    }
  }
  const summarySource = input.summarySource ?? 'antigravity-history';
  const sourceMarkerPath = input.sourceMarkerPath ?? '$.antigravitySourceId';
  const stale = (
    ctx.db
      .prepare(
        `SELECT id
           FROM records
          WHERE session_id = ?
            AND json_extract(summary, '$.source') = ?
            AND json_extract(summary, ?) = ?`,
      )
      .all(input.sessionId, summarySource, sourceMarkerPath, input.sourceId) as Array<{
      id: unknown;
    }>
  )
    .map((row) => String(row.id))
    .filter((id) => !keep.has(id));
  if (!stale.length) return 0;
  const scopes = [
    `session:${input.sessionId}`,
    `source:${input.sourceId}`,
    `row:source:${input.sourceId}`,
    'clones:global',
    'clones:group',
  ];
  const scopesJson = JSON.stringify(scopes);
  let deleted = 0;
  ctx.transaction(() => {
    deleted = deleteRecordIds(ctx, stale, false);
    if (deleted > 0 && hasTable(ctx.db, 'session_cost_totals')) {
      ctx.db
        .prepare(
          `DELETE FROM session_cost_totals
            WHERE scope IN (SELECT value FROM json_each(?))
               OR scope LIKE 'clone:source:%'`,
        )
        .run(scopesJson);
    }
  });
  return deleted;
}

/**
 * Mark previously available `agent_sources` for `agent` under scanned roots that were not observed
 * in the latest full scan as `'missing'`, preserving already-imported history and cost records.
 */
export function markAgentSourcesMissing(
  ctx: StorageRequestContext,
  agent: KnownAgentId,
  seenSourceIds: readonly string[],
  scannedRoots: readonly string[],
): number {
  if (!hasTable(ctx.db, 'agent_sources') || !scannedRoots.length) return 0;
  let changed = 0;
  ctx.transaction(() => {
    const seenJson = JSON.stringify([...seenSourceIds]);
    const rootsJson = JSON.stringify([...scannedRoots]);
    const result = ctx.db
      .prepare(
        `UPDATE agent_sources
            SET status = 'missing'
          WHERE agent = ?
            AND status = 'available'
            AND root IN (SELECT value FROM json_each(?))
            AND id NOT IN (SELECT value FROM json_each(?))`,
      )
      .run(agent, rootsJson, seenJson);
    changed = Number(result.changes ?? 0);
  });
  return changed;
}
