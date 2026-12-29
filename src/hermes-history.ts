import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type AgentDiscoverOptions,
  type AgentSourceModelUsage,
  type CanonicalTurn,
  isMissingPathError,
} from './agent-history.ts';
import { object } from './protocol.ts';
import { normalizeHermesUsage } from './server-hermes-routes.ts';
import { firstUserTitle } from './session-title.ts';
import type { RequestBody } from './storage-types.ts';

export const HERMES_STATE_DB_FILENAME = 'state.db';

export interface HermesSessionArtifact {
  root: string;
  resolvedRoot: string;
  path: string;
  dir: string;
  sessionId: string;
  identity: string;
  size: number;
  mtimeMs: number;
}

export interface HermesModelUsageSpan {
  model: string;
  billingProvider: string | null;
  task: string;
  apiCallCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  firstSeen: number;
  lastSeen: number;
}

export interface HermesSessionRowData {
  id: string;
  source: string;
  model: string | null;
  modelConfig: Record<string, unknown>;
  systemPrompt: string | null;
  parentSessionId: string | null;
  startedAt: number;
  endedAt: number | null;
  endReason: string | null;
  lastActivityAt: number | null;
  messageCount: number;
  apiCallCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  cwd: string | null;
  billingProvider: string | null;
  title: string | null;
  modelUsage: HermesModelUsageSpan[];
}

export interface HermesMessageRowData {
  id: number;
  role: string;
  content: string | null;
  toolCallId: string | null;
  toolCallsRaw: string | null;
  toolName: string | null;
  timestamp: number;
  finishReason: string | null;
  reasoning: string | null;
  reasoningContent: string | null;
  reasoningDetailsRaw: string | null;
  compressedSummary: boolean;
  messageUid?: string | null;
  active?: boolean;
  errorModel?: string | null;
}

export interface HermesParsedSession {
  session: HermesSessionRowData;
  messages: HermesMessageRowData[];
  warnings: string[];
}

export interface HermesReconstructedSession {
  sessionId: string;
  sessionName: string | null;
  firstUser: string | null;
  cwd: string | null;
  origin: string | null;
  parentSession: string | null;
  lastModel: string | null;
  lastProvider: string | null;
  updatedAt: string;
  replies: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  modelUsage: AgentSourceModelUsage[];
  turns: CanonicalTurn[];
  truncated: boolean;
  warnings: string[];
}

function expandHome(raw: string): string {
  return resolve(raw.replace(/^~(?=$|[\\/])/u, homedir()));
}

/**
 * Resolve the primary Hermes Agent home directory (`$HERMES_HOME`, `%LOCALAPPDATA%/hermes` on
 * Windows, or `~/.hermes` on Unix/macOS).
 */
export function getHermesHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.HERMES_HOME?.trim();
  if (override) return expandHome(override);
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) return resolve(localAppData, 'hermes');
  }
  return join(homedir(), '.hermes');
}

/**
 * Return all configured Hermes profile roots: the primary `$HERMES_HOME`, any profile directories
 * under `$HERMES_HOME/profiles/*` that contain a `state.db`, and explicit paths from
 * `LOOM_HERMES_SESSION_DIRS`.
 */
export function configuredHermesRoots(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (candidate: string) => {
    const resolved = resolve(candidate);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  };

  const primaryHome = getHermesHomeDir(env, platform);
  push(primaryHome);

  const profilesDir = join(primaryHome, 'profiles');
  try {
    const entries = readdirSync(profilesDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      const profileDir = join(profilesDir, entry.name);
      if (existsSync(join(profileDir, HERMES_STATE_DB_FILENAME))) {
        push(profileDir);
      }
    }
  } catch {
    // Profiles directory does not exist or is unreadable.
  }

  for (const part of (env.LOOM_HERMES_SESSION_DIRS ?? '').split(delimiter)) {
    const trimmed = part.trim();
    if (trimmed) push(expandHome(trimmed));
  }

  return out;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    Boolean(rel) &&
    !isAbsolute(rel) &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../')
  );
}

function openHermesDbReadOnly(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 1000');
  } catch {
    // Ignore pragma errors on strict read-only databases.
  }
  return db;
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
  return new Set(rows.map((r) => String(r.name ?? '')).filter(Boolean));
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  );
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonblankString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function epochSecondsToMs(seconds: number | null): number {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return 0;
  // Guard against milliseconds accidentally stored as seconds.
  return seconds > 1e12 ? Math.round(seconds) : Math.round(seconds * 1000);
}

function sessionIdentity(row: {
  id: string;
  messageCount: number;
  apiCallCount: number;
  activityMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  title: string | null;
}): string {
  const titleDigest = row.title
    ? createHash('sha256').update(row.title).digest('hex').slice(0, 8)
    : '';
  return [
    row.id,
    row.messageCount,
    row.apiCallCount,
    row.activityMs,
    row.inputTokens,
    row.outputTokens,
    row.cacheReadTokens,
    row.cacheWriteTokens,
    titleDigest,
  ].join(':');
}

function sessionSyntheticSize(row: {
  messageCount: number;
  apiCallCount: number;
  inputTokens: number;
  outputTokens: number;
}): number {
  return (
    Math.max(0, Math.trunc(row.messageCount)) +
    Math.max(0, Math.trunc(row.apiCallCount)) +
    Math.max(0, Math.trunc(row.inputTokens)) +
    Math.max(0, Math.trunc(row.outputTokens))
  );
}

/**
 * Discover all non-hidden Hermes sessions across configured profile roots (read-only).
 * Uses purely per-session identity/size/mtimeMs derived from each session row so writes to other
 * sessions in the shared `state.db` never trigger unnecessary re-parses or Trash resurrection.
 */
export async function discoverHermesSessionArtifacts(
  roots: readonly string[],
  options?: AgentDiscoverOptions,
): Promise<{
  artifacts: HermesSessionArtifact[];
  missingRoots: string[];
  partialRoots?: string[];
}> {
  const strict = options?.strict === true;
  const artifacts: HermesSessionArtifact[] = [];
  const missingRoots: string[] = [];
  const partialRootSet = new Set<string>();
  const seenDbPaths = new Set<string>();
  const markPartial = (root: string, resolvedRoot?: string) => {
    partialRootSet.add(root);
    if (resolvedRoot) partialRootSet.add(resolvedRoot);
  };

  for (const root of roots) {
    let resolvedRoot: string;
    try {
      const info = await lstat(root);
      if (!info.isDirectory() && !info.isSymbolicLink()) {
        missingRoots.push(root);
        continue;
      }
      resolvedRoot = await realpath(root);
    } catch (error) {
      if (isMissingPathError(error)) {
        missingRoots.push(root);
        continue;
      }
      if (strict) throw error;
      markPartial(root);
      continue;
    }

    const dbPath = join(resolvedRoot, HERMES_STATE_DB_FILENAME);
    let dbRealPath: string;
    try {
      const dbStat = await lstat(dbPath);
      if (!dbStat.isFile() || dbStat.isSymbolicLink()) continue;
      dbRealPath = await realpath(dbPath);
      if (!isInsideRoot(resolvedRoot, dbRealPath)) continue;
    } catch (error) {
      if (isMissingPathError(error)) continue;
      if (strict) throw error;
      markPartial(root, resolvedRoot);
      continue;
    }

    if (seenDbPaths.has(dbRealPath)) continue;
    seenDbPaths.add(dbRealPath);

    let db: DatabaseSync | undefined;
    try {
      db = openHermesDbReadOnly(dbRealPath);
      if (!hasTable(db, 'sessions')) continue;
      const cols = tableColumns(db, 'sessions');
      if (!cols.has('id')) continue;

      const col = (name: string, fallbackSql = 'NULL') => (cols.has(name) ? name : fallbackSql);
      const whereClause = cols.has('hidden') ? 'WHERE COALESCE(hidden, 0) = 0' : '';
      const orderExpr = cols.has('last_activity_at')
        ? 'COALESCE(last_activity_at, ended_at, started_at, 0)'
        : cols.has('ended_at')
          ? 'COALESCE(ended_at, started_at, 0)'
          : 'COALESCE(started_at, 0)';

      const sql = `SELECT
        id,
        ${col('started_at', '0')} AS started_at,
        ${col('ended_at', 'NULL')} AS ended_at,
        ${col('last_activity_at', 'NULL')} AS last_activity_at,
        ${col('message_count', '0')} AS message_count,
        ${col('api_call_count', '0')} AS api_call_count,
        ${col('input_tokens', '0')} AS input_tokens,
        ${col('output_tokens', '0')} AS output_tokens,
        ${col('cache_read_tokens', '0')} AS cache_read_tokens,
        ${col('cache_write_tokens', '0')} AS cache_write_tokens,
        ${col('title', 'NULL')} AS title
      FROM sessions
      ${whereClause}
      ORDER BY ${orderExpr} DESC, id ASC`;

      const rows = db.prepare(sql).all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const sessionId = nonblankString(row.id);
        if (!sessionId) continue;
        const messageCount = finiteNumber(row.message_count, 0);
        const apiCallCount = finiteNumber(row.api_call_count, 0);
        const inputTokens = finiteNumber(row.input_tokens, 0);
        const outputTokens = finiteNumber(row.output_tokens, 0);
        const cacheReadTokens = finiteNumber(row.cache_read_tokens, 0);
        const cacheWriteTokens = finiteNumber(row.cache_write_tokens, 0);
        const title = nonblankString(row.title);
        const activitySec =
          optionalNumber(row.last_activity_at) ??
          optionalNumber(row.ended_at) ??
          optionalNumber(row.started_at) ??
          0;
        const activityMs = epochSecondsToMs(activitySec);

        artifacts.push({
          root,
          resolvedRoot,
          path: dbRealPath,
          dir: resolvedRoot,
          sessionId,
          identity: sessionIdentity({
            id: sessionId,
            messageCount,
            apiCallCount,
            activityMs,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            title,
          }),
          size: sessionSyntheticSize({ messageCount, apiCallCount, inputTokens, outputTokens }),
          mtimeMs: activityMs,
        });
      }
    } catch (error) {
      if (isMissingPathError(error)) continue;
      if (strict) throw error;
      markPartial(root, resolvedRoot);
    } finally {
      db?.close();
    }
  }

  return {
    artifacts,
    missingRoots,
    ...(partialRootSet.size > 0 ? { partialRoots: [...partialRootSet] } : {}),
  };
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    return object(JSON.parse(raw));
  } catch {
    return {};
  }
}

/**
 * Read a single Hermes session and its visible transcript messages from `state.db` in read-only mode.
 */
export function readHermesSqliteSession(
  dbPath: string,
  sessionId: string,
): HermesParsedSession | null {
  const db = openHermesDbReadOnly(dbPath);
  try {
    if (!hasTable(db, 'sessions')) return null;
    const sCols = tableColumns(db, 'sessions');
    const col = (name: string, fallbackSql = 'NULL') => (sCols.has(name) ? name : fallbackSql);

    const row = db
      .prepare(
        `SELECT
          id,
          ${col('source', "'cli'")} AS source,
          ${col('model')} AS model,
          ${col('model_config')} AS model_config,
          ${col('system_prompt')} AS system_prompt,
          ${col('system_prompt_hash')} AS system_prompt_hash,
          ${col('parent_session_id')} AS parent_session_id,
          ${col('started_at', '0')} AS started_at,
          ${col('ended_at')} AS ended_at,
          ${col('end_reason')} AS end_reason,
          ${col('last_activity_at')} AS last_activity_at,
          ${col('message_count', '0')} AS message_count,
          ${col('api_call_count', '0')} AS api_call_count,
          ${col('input_tokens', '0')} AS input_tokens,
          ${col('output_tokens', '0')} AS output_tokens,
          ${col('cache_read_tokens', '0')} AS cache_read_tokens,
          ${col('cache_write_tokens', '0')} AS cache_write_tokens,
          ${col('reasoning_tokens', '0')} AS reasoning_tokens,
          ${col('cwd')} AS cwd,
          ${col('billing_provider')} AS billing_provider,
          ${col('title')} AS title
        FROM sessions
        WHERE id = ?`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;

    if (!row) return null;

    let systemPrompt = nonblankString(row.system_prompt);
    const systemPromptHash = nonblankString(row.system_prompt_hash);
    if (!systemPrompt && systemPromptHash && hasTable(db, 'system_prompts')) {
      const promptRow = db
        .prepare('SELECT prompt FROM system_prompts WHERE hash = ?')
        .get(systemPromptHash) as { prompt?: unknown } | undefined;
      systemPrompt = nonblankString(promptRow?.prompt);
    }

    let model = nonblankString(row.model);
    let billingProvider = nonblankString(row.billing_provider);
    let inputTokens = finiteNumber(row.input_tokens, 0);
    let outputTokens = finiteNumber(row.output_tokens, 0);
    let cacheReadTokens = finiteNumber(row.cache_read_tokens, 0);
    let cacheWriteTokens = finiteNumber(row.cache_write_tokens, 0);
    let reasoningTokens = finiteNumber(row.reasoning_tokens, 0);
    const modelUsage: HermesModelUsageSpan[] = [];

    if (hasTable(db, 'session_model_usage')) {
      const uCols = tableColumns(db, 'session_model_usage');
      const uCol = (name: string, fallbackSql = 'NULL') => (uCols.has(name) ? name : fallbackSql);
      const usageRows = db
        .prepare(
          `SELECT ${uCol('model')} AS model,
                  ${uCol('billing_provider')} AS billing_provider,
                  ${uCol('task', "''")} AS task,
                  ${uCol('api_call_count', '0')} AS api_call_count,
                  ${uCol('input_tokens', '0')} AS input_tokens,
                  ${uCol('output_tokens', '0')} AS output_tokens,
                  ${uCol('cache_read_tokens', '0')} AS cache_read_tokens,
                  ${uCol('cache_write_tokens', '0')} AS cache_write_tokens,
                  ${uCol('reasoning_tokens', '0')} AS reasoning_tokens,
                  ${uCol('first_seen', '0')} AS first_seen,
                  ${uCol('last_seen', '0')} AS last_seen
             FROM session_model_usage
            WHERE session_id = ?
            ORDER BY CASE WHEN COALESCE(${uCol('task', "''")}, '') = '' THEN 0 ELSE 1 END,
                     COALESCE(${uCol('last_seen', '0')}, 0) DESC`,
        )
        .all(sessionId) as Array<Record<string, unknown>>;
      if (usageRows.length > 0) {
        const primary = usageRows[0];
        if (!model) model = nonblankString(primary?.model);
        if (!billingProvider) billingProvider = nonblankString(primary?.billing_provider);
        for (const u of usageRows) {
          const spanModel = nonblankString(u.model);
          if (spanModel) {
            modelUsage.push({
              model: spanModel,
              billingProvider: nonblankString(u.billing_provider),
              task: nonblankString(u.task) ?? '',
              apiCallCount: Math.max(0, Math.trunc(finiteNumber(u.api_call_count, 0))),
              inputTokens: Math.max(0, Math.trunc(finiteNumber(u.input_tokens, 0))),
              outputTokens: Math.max(0, Math.trunc(finiteNumber(u.output_tokens, 0))),
              cacheReadTokens: Math.max(0, Math.trunc(finiteNumber(u.cache_read_tokens, 0))),
              cacheWriteTokens: Math.max(0, Math.trunc(finiteNumber(u.cache_write_tokens, 0))),
              reasoningTokens: Math.max(0, Math.trunc(finiteNumber(u.reasoning_tokens, 0))),
              firstSeen: finiteNumber(u.first_seen, 0),
              lastSeen: finiteNumber(u.last_seen, 0),
            });
          }
        }
        if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0) {
          const primaryUsage = modelUsage.filter((u) => u.task === '');
          const sumSource = primaryUsage.length > 0 ? primaryUsage : modelUsage;
          for (const u of sumSource) {
            inputTokens += u.inputTokens;
            outputTokens += u.outputTokens;
            cacheReadTokens += u.cacheReadTokens;
            cacheWriteTokens += u.cacheWriteTokens;
            reasoningTokens += u.reasoningTokens;
          }
        }
      }
    }

    const warnings: string[] = [];
    const messages: HermesMessageRowData[] = [];
    if (hasTable(db, 'messages')) {
      const mCols = tableColumns(db, 'messages');
      const mCol = (name: string, fallbackSql = 'NULL') => (mCols.has(name) ? name : fallbackSql);
      const visibilityFilter =
        mCols.has('active') && mCols.has('compacted')
          ? 'AND (COALESCE(active, 1) = 1 OR COALESCE(compacted, 0) = 1)'
          : mCols.has('active')
            ? 'AND COALESCE(active, 1) = 1'
            : '';
      const orderBy = mCols.has('display_order')
        ? 'ORDER BY COALESCE(display_order, id) ASC, id ASC'
        : 'ORDER BY id ASC';

      const msgRows = db
        .prepare(
          `SELECT
            id,
            role,
            ${mCol('content')} AS content,
            ${mCol('tool_call_id')} AS tool_call_id,
            ${mCol('tool_calls')} AS tool_calls,
            ${mCol('tool_name')} AS tool_name,
            ${mCol('timestamp', '0')} AS timestamp,
            ${mCol('finish_reason')} AS finish_reason,
            ${mCol('reasoning')} AS reasoning,
            ${mCol('reasoning_content')} AS reasoning_content,
            ${mCol('reasoning_details')} AS reasoning_details,
            ${mCol('_compressed_summary', '0')} AS compressed_summary,
            ${mCol('message_uid')} AS message_uid,
            ${mCol('active', '1')} AS active,
            ${mCol('display_metadata')} AS display_metadata
          FROM messages
          WHERE session_id = ?
          ${visibilityFilter}
          ${orderBy}`,
        )
        .all(sessionId) as Array<Record<string, unknown>>;

      const seenUidIndex = new Map<string, number>();
      for (const m of msgRows) {
        const role = nonblankString(m.role);
        if (!role) continue;
        const messageUid = nonblankString(m.message_uid);
        const active = Number(m.active ?? 1) !== 0;
        const meta = parseJsonObject(m.display_metadata);
        const errorSurface = object(meta.error_surface);
        const errorModel = nonblankString(errorSurface.model);
        const rowData: HermesMessageRowData = {
          id: Math.trunc(finiteNumber(m.id, 0)),
          role,
          content: typeof m.content === 'string' ? m.content : null,
          toolCallId: nonblankString(m.tool_call_id),
          toolCallsRaw: typeof m.tool_calls === 'string' ? m.tool_calls : null,
          toolName: nonblankString(m.tool_name),
          timestamp: finiteNumber(m.timestamp, 0),
          finishReason: nonblankString(m.finish_reason),
          reasoning: typeof m.reasoning === 'string' && m.reasoning ? m.reasoning : null,
          reasoningContent:
            typeof m.reasoning_content === 'string' && m.reasoning_content
              ? m.reasoning_content
              : null,
          reasoningDetailsRaw:
            typeof m.reasoning_details === 'string' && m.reasoning_details
              ? m.reasoning_details
              : null,
          compressedSummary: Number(m.compressed_summary ?? 0) === 1,
          ...(messageUid ? { messageUid } : {}),
          active,
          ...(errorModel ? { errorModel } : {}),
        };
        if (messageUid) {
          const prevIndex = seenUidIndex.get(messageUid);
          if (prevIndex !== undefined) {
            const prev = messages[prevIndex];
            // Prefer an active row over a compacted duplicate; otherwise keep the earliest ID.
            if (prev && !prev.active && active) {
              messages[prevIndex] = rowData;
            }
            continue;
          }
          seenUidIndex.set(messageUid, messages.length);
        }
        messages.push(rowData);
      }
    }

    return {
      session: {
        id: sessionId,
        source: nonblankString(row.source) ?? 'cli',
        model,
        modelConfig: parseJsonObject(row.model_config),
        systemPrompt,
        parentSessionId: nonblankString(row.parent_session_id),
        startedAt: finiteNumber(row.started_at, 0),
        endedAt: optionalNumber(row.ended_at),
        endReason: nonblankString(row.end_reason),
        lastActivityAt: optionalNumber(row.last_activity_at),
        messageCount: Math.trunc(finiteNumber(row.message_count, messages.length)),
        apiCallCount: Math.trunc(finiteNumber(row.api_call_count, 0)),
        inputTokens: Math.trunc(inputTokens),
        outputTokens: Math.trunc(outputTokens),
        cacheReadTokens: Math.trunc(cacheReadTokens),
        cacheWriteTokens: Math.trunc(cacheWriteTokens),
        reasoningTokens: Math.trunc(reasoningTokens),
        cwd: nonblankString(row.cwd),
        billingProvider,
        title: nonblankString(row.title),
        modelUsage,
      },
      messages,
      warnings,
    };
  } finally {
    db.close();
  }
}

export function deterministicHermesHistoryId(sessionId: string, messageRowId: number): string {
  const bytes = createHash('sha256')
    .update(`hermes-history\0${sessionId}\0${messageRowId}`)
    .digest()
    .subarray(0, 16);
  const b6 = bytes[6] ?? 0;
  const b8 = bytes[8] ?? 0;
  bytes[6] = (b6 & 0x0f) | 0x50;
  bytes[8] = (b8 & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function normalizeHermesToolCalls(raw: string | null): Record<string, unknown>[] {
  if (!raw?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: Record<string, unknown>[] = [];
  for (const item of parsed) {
    const entry = object(item);
    const fn = object(entry.function);
    const id =
      nonblankString(entry.id) ?? nonblankString(entry.call_id) ?? `call_${out.length + 1}`;
    const name = nonblankString(fn.name) ?? nonblankString(entry.name);
    if (!name) continue;
    const rawArgs = fn.arguments ?? entry.arguments ?? '';
    const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
    out.push({
      id,
      type: 'function',
      function: { name, arguments: args },
    });
  }
  return out;
}

function toCanonicalMessage(msg: HermesMessageRowData): Record<string, unknown> {
  const out: Record<string, unknown> = {
    role: msg.role,
    content: msg.content ?? '',
  };
  if (msg.role === 'tool') {
    if (msg.toolCallId) out.tool_call_id = msg.toolCallId;
    if (msg.toolName) out.name = msg.toolName;
    return out;
  }
  if (msg.role === 'assistant') {
    const toolCalls = normalizeHermesToolCalls(msg.toolCallsRaw);
    if (toolCalls.length > 0) out.tool_calls = toolCalls;
    const reasoning = msg.reasoningContent ?? msg.reasoning;
    if (reasoning) out.reasoning_content = reasoning;
    if (msg.reasoningDetailsRaw) {
      try {
        const parsed = JSON.parse(msg.reasoningDetailsRaw);
        if (Array.isArray(parsed) && parsed.length > 0) out.reasoning_details = parsed;
      } catch {
        // Ignore malformed reasoning_details JSON.
      }
    }
  }
  return out;
}

interface HashedUnit {
  value: Record<string, unknown>;
  hash: string;
}

function hashMessageUnit(msg: Record<string, unknown>): HashedUnit {
  return {
    value: msg,
    hash: createHash('sha256').update(JSON.stringify(msg)).digest('hex'),
  };
}

function resolveTurnModelForTimestamp(
  timestampSec: number,
  primarySpans: readonly HermesModelUsageSpan[],
  fallbackModel: string | null,
  fallbackProvider: string | null,
  errorModel?: string | null,
): { model: string | null; provider: string | null } {
  if (errorModel) {
    return { model: errorModel, provider: fallbackProvider };
  }
  if (!primarySpans.length) {
    return { model: fallbackModel, provider: fallbackProvider };
  }
  if (primarySpans.length === 1) {
    const only = primarySpans[0];
    return {
      model: only?.model ?? fallbackModel,
      provider: only?.billingProvider ?? fallbackProvider,
    };
  }
  const timed = primarySpans.filter(
    (span) => span.firstSeen > 0 && span.lastSeen >= span.firstSeen,
  );
  if (timestampSec > 0 && timed.length > 0) {
    // Allow 2s jitter for message write vs usage bookkeeping; pick the narrowest containing window
    // so temporary model switches nested inside a longer-lived model window resolve accurately.
    const toleranceSec = 2;
    const containing = timed.filter(
      (span) =>
        timestampSec >= span.firstSeen - toleranceSec &&
        timestampSec <= span.lastSeen + toleranceSec,
    );
    if (containing.length > 0) {
      containing.sort((a, b) => {
        const widthDiff = a.lastSeen - a.firstSeen - (b.lastSeen - b.firstSeen);
        if (Math.abs(widthDiff) > 1e-6) return widthDiff;
        return b.firstSeen - a.firstSeen;
      });
      const best = containing[0];
      if (best) {
        return { model: best.model, provider: best.billingProvider ?? fallbackProvider };
      }
    }
    let nearest: HermesModelUsageSpan | undefined;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const span of timed) {
      const dist =
        timestampSec < span.firstSeen
          ? span.firstSeen - timestampSec
          : timestampSec > span.lastSeen
            ? timestampSec - span.lastSeen
            : 0;
      if (dist < bestDistance) {
        bestDistance = dist;
        nearest = span;
      }
    }
    if (nearest) {
      return { model: nearest.model, provider: nearest.billingProvider ?? fallbackProvider };
    }
  }
  return { model: fallbackModel, provider: fallbackProvider };
}

function summarizeHermesModelUsage(
  spans: readonly HermesModelUsageSpan[],
  fallbackProvider: string | null,
  fallbackUpdatedAt: string,
): AgentSourceModelUsage[] {
  const primary = spans.filter((span) => span.task === '');
  const active = primary.length > 0 ? primary : spans;
  if (!active.length) return [];
  const grouped = new Map<
    string,
    {
      model: string;
      provider: string | null;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      calls: number;
      lastSeenMs: number;
    }
  >();
  for (const span of active) {
    const provider = span.billingProvider ?? fallbackProvider;
    const key = `${span.model}\0${provider ?? ''}`;
    const lastSeenMs = epochSecondsToMs(span.lastSeen || span.firstSeen);
    const existing = grouped.get(key);
    if (existing) {
      existing.inputTokens += span.inputTokens;
      existing.outputTokens += span.outputTokens;
      existing.cacheReadTokens += span.cacheReadTokens;
      existing.cacheWriteTokens += span.cacheWriteTokens;
      existing.calls += span.apiCallCount;
      if (lastSeenMs > existing.lastSeenMs) existing.lastSeenMs = lastSeenMs;
    } else {
      grouped.set(key, {
        model: span.model,
        provider,
        inputTokens: span.inputTokens,
        outputTokens: span.outputTokens,
        cacheReadTokens: span.cacheReadTokens,
        cacheWriteTokens: span.cacheWriteTokens,
        calls: span.apiCallCount,
        lastSeenMs,
      });
    }
  }
  return [...grouped.values()]
    .filter(
      (entry) =>
        entry.inputTokens > 0 ||
        entry.outputTokens > 0 ||
        entry.cacheReadTokens > 0 ||
        entry.cacheWriteTokens > 0,
    )
    .map((entry) => ({
      model: entry.model,
      ...(entry.provider ? { provider: entry.provider } : {}),
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      cacheReadTokens: entry.cacheReadTokens,
      cacheWriteTokens: entry.cacheWriteTokens,
      ...(entry.calls > 0 ? { calls: entry.calls } : {}),
      updatedAt:
        entry.lastSeenMs > 0 ? new Date(entry.lastSeenMs).toISOString() : fallbackUpdatedAt,
    }));
}

/**
 * Reconstruct chronological Context Loom `CanonicalTurn`s from a parsed Hermes SQLite session.
 */
export function reconstructHermesSession(
  parsed: HermesParsedSession,
  sourceId: string,
): HermesReconstructedSession {
  const { session, messages, warnings } = parsed;
  const sessionId = session.id;
  const delegateFrom = nonblankString(session.modelConfig._delegate_from);
  const parentSession = session.parentSessionId ?? delegateFrom;
  const isSubagent = session.source === 'subagent' || Boolean(delegateFrom);
  const origin = isSubagent ? 'subagent' : null;
  const model = session.model;
  const provider = session.billingProvider;
  const primaryModelSpans = (session.modelUsage ?? []).filter((span) => span.task === '');

  const userMessagesForTitle = messages
    .filter((m) => m.role === 'user' && !m.compressedSummary && m.content)
    .map((m) => ({ role: 'user', content: m.content as string }));
  const firstUser = firstUserTitle(userMessagesForTitle);
  const sessionName = session.title;

  const systemUnit = session.systemPrompt
    ? hashMessageUnit({ role: 'system', content: session.systemPrompt })
    : null;
  let contextUnits: HashedUnit[] = systemUnit ? [systemUnit] : [];

  const turns: CanonicalTurn[] = [];
  let maxTimeMs = Math.max(
    epochSecondsToMs(session.startedAt),
    epochSecondsToMs(session.endedAt),
    epochSecondsToMs(session.lastActivityAt),
  );
  let turnIndex = 0;

  for (const msg of messages) {
    const msgTimeMs = epochSecondsToMs(msg.timestamp);
    if (msgTimeMs > maxTimeMs) maxTimeMs = msgTimeMs;

    const canonical = toCanonicalMessage(msg);
    const unit = hashMessageUnit(canonical);

    if (msg.compressedSummary) {
      // In-place compaction summary replaces the active context window for subsequent turns.
      contextUnits = systemUnit ? [systemUnit, unit] : [unit];
      continue;
    }

    if (msg.role === 'assistant') {
      turnIndex += 1;
      const { model: turnModel, provider: turnProvider } = resolveTurnModelForTimestamp(
        msg.timestamp,
        primaryModelSpans,
        model,
        provider,
        msg.errorModel,
      );
      const unitHashes = {
        messages: contextUnits.map((u) => u.hash),
        tools: [] as string[],
      };
      const request: RequestBody = {
        ...(turnModel ? { model: turnModel } : {}),
        messages: contextUnits.map((u) => u.value),
      };
      const createdAtMs = msgTimeMs > 0 ? msgTimeMs : maxTimeMs || Date.now();
      const createdAt = new Date(createdAtMs).toISOString();
      const interrupted = msg.finishReason === 'interrupted' || msg.finishReason === 'cancelled';
      const status: 'complete' | 'interrupted' = interrupted ? 'interrupted' : 'complete';
      const response = {
        messages: [canonical],
        model: turnModel,
        responseId: null,
        usage: null,
        complete: !interrupted,
        parseError: false,
        upstreamError: interrupted ? 'Hermes turn was interrupted' : null,
      };
      const responseHash = createHash('sha256').update(JSON.stringify(response)).digest('hex');
      const contentHash = createHash('sha256')
        .update(
          JSON.stringify({
            request: { ...(turnModel ? { model: turnModel } : {}), ...unitHashes },
            response: responseHash,
            createdAt,
            provider: turnProvider,
            status,
          }),
        )
        .digest('hex');

      turns.push({
        id: deterministicHermesHistoryId(sessionId, msg.id),
        agent: 'hermes',
        sourceId,
        sessionId,
        seq: msg.id,
        turn: turnIndex,
        step: null,
        createdAt,
        contentHash,
        unitHashes,
        request,
        response,
        status,
        summary: {
          source: 'hermes-history',
          client: 'hermes',
          ...(turnProvider ? { provider: turnProvider } : {}),
          ...(session.cwd ? { cwd: session.cwd } : {}),
          ...(origin ? { origin } : {}),
          ...(parentSession ? { parentSession } : {}),
          ...(sessionName ? { sessionName } : {}),
          ...(firstUser ? { firstUser } : {}),
          ...(turnModel ? { model: turnModel } : {}),
          responseId: null,
          responseModel: turnModel,
          usage: null,
          complete: !interrupted,
          agentHistory: {
            agent: 'hermes',
            sourceId,
            seq: msg.id,
            turn: turnIndex,
            contentHash,
            reconstructed: true,
          },
        },
      });
    }

    contextUnits.push(unit);
  }

  const normalizedTotals = normalizeHermesUsage({
    input_tokens: session.inputTokens,
    output_tokens: session.outputTokens,
    cache_read_tokens: session.cacheReadTokens,
    cache_write_tokens: session.cacheWriteTokens,
    reasoning_tokens: session.reasoningTokens,
  });
  const hasTotals = normalizedTotals !== null;
  const updatedAt = new Date(maxTimeMs > 0 ? maxTimeMs : Date.now()).toISOString();
  const modelUsage = summarizeHermesModelUsage(session.modelUsage ?? [], provider, updatedAt);

  return {
    sessionId,
    sessionName,
    firstUser,
    cwd: session.cwd,
    origin,
    parentSession,
    lastModel: model,
    lastProvider: provider,
    updatedAt,
    replies: turns.length,
    inputTokens: hasTotals ? session.inputTokens : null,
    outputTokens: hasTotals ? session.outputTokens : null,
    cacheReadTokens: hasTotals ? session.cacheReadTokens : null,
    cacheWriteTokens: hasTotals ? session.cacheWriteTokens : null,
    totalTokens:
      normalizedTotals && typeof normalizedTotals.total_tokens === 'number'
        ? normalizedTotals.total_tokens
        : null,
    modelUsage,
    turns,
    truncated: false,
    warnings,
  };
}
