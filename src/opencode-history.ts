import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type AgentDiscoverOptions,
  type CanonicalTurn,
  isMissingPathError,
} from './agent-history.ts';
import { object } from './protocol.ts';
import { firstUserTitle } from './session-title.ts';
import type { RequestBody } from './storage-types.ts';

export const OPENCODE_DB_FILENAME = 'opencode.db';

export type OpenCodeSchemaVersion = 'v2' | 'v1';

export interface OpenCodeSessionArtifact {
  root: string;
  resolvedRoot: string;
  path: string;
  dir: string;
  dbName: string;
  schema: OpenCodeSchemaVersion;
  sessionId: string;
  identity: string;
  size: number;
  mtimeMs: number;
}

export interface OpenCodeTokenCounts {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface OpenCodeSessionRowData {
  id: string;
  schema: OpenCodeSchemaVersion;
  parentId: string | null;
  directory: string | null;
  title: string | null;
  agent: string | null;
  modelId: string | null;
  providerId: string | null;
  cost: number;
  tokens: OpenCodeTokenCounts;
  timeCreated: number;
  timeUpdated: number;
}

export interface OpenCodeToolCallData {
  id: string;
  name: string;
  input: Record<string, unknown>;
  status: string;
  output: string | null;
  error: string | null;
}

export interface OpenCodeMessageData {
  id: string;
  seq: number;
  type: 'user' | 'assistant' | 'system' | 'synthetic' | 'compaction' | 'other';
  timeCreated: number;
  timeCompleted: number | null;
  text: string;
  reasoning: string | null;
  toolCalls: OpenCodeToolCallData[];
  modelId: string | null;
  providerId: string | null;
  finish: string | null;
  error: string | null;
  tokens: OpenCodeTokenCounts | null;
  compactionSummary: string | null;
}

export interface OpenCodeParsedSession {
  session: OpenCodeSessionRowData;
  messages: OpenCodeMessageData[];
  warnings: string[];
}

export interface OpenCodeReconstructedSession {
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
  turns: CanonicalTurn[];
  truncated: boolean;
  warnings: string[];
}

function expandHome(raw: string): string {
  return resolve(raw.replace(/^~(?=$|[\\/])/u, homedir()));
}

/**
 * Resolve OpenCode's global data directory (`$XDG_DATA_HOME/opencode` or `~/.local/share/opencode`),
 * matching `packages/util/src/global-roots.ts` across all platforms.
 */
export function getOpenCodeDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdgData = env.XDG_DATA_HOME?.trim();
  if (xdgData) return join(expandHome(xdgData), 'opencode');
  return join(homedir(), '.local', 'share', 'opencode');
}

/**
 * Resolve OpenCode's global config directory (`$OPENCODE_CONFIG_DIR`, `$XDG_CONFIG_HOME/opencode`,
 * or `~/.config/opencode`).
 */
export function getOpenCodeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.OPENCODE_CONFIG_DIR?.trim();
  if (explicit) return expandHome(explicit);
  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfig) return join(expandHome(xdgConfig), 'opencode');
  return join(homedir(), '.config', 'opencode');
}

/**
 * Return all configured OpenCode data roots: the XDG data dir, the directory of `OPENCODE_DB`
 * when pointing to a file, and any explicit paths from `LOOM_OPENCODE_SESSION_DIRS`.
 */
export function configuredOpenCodeRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (candidate: string) => {
    const resolved = resolve(candidate);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  };

  const dataDir = getOpenCodeDataDir(env);
  push(dataDir);

  const explicitDb = env.OPENCODE_DB?.trim();
  if (explicitDb && explicitDb !== ':memory:') {
    const dbPath = isAbsolute(explicitDb) ? resolve(explicitDb) : resolve(dataDir, explicitDb);
    push(dirname(dbPath));
  }

  for (const part of (env.LOOM_OPENCODE_SESSION_DIRS ?? '').split(delimiter)) {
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

function openOpenCodeDbReadOnly(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 1000');
  } catch {
    // Ignore pragma errors on strict read-only databases.
  }
  return db;
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  );
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
  return new Set(rows.map((r) => String(r.name ?? '')).filter(Boolean));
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

function normalizeTimestampMs(raw: number | null): number {
  if (raw === null || !Number.isFinite(raw) || raw <= 0) return 0;
  // OpenCode stores epoch milliseconds; guard against seconds if ever encountered.
  return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    return object(JSON.parse(raw));
  } catch {
    return {};
  }
}

function normalizeOpenCodeUsage(
  tokens: OpenCodeTokenCounts | null,
): Record<string, unknown> | null {
  if (!tokens) return null;
  const input = Math.max(0, Math.trunc(tokens.input));
  const output = Math.max(0, Math.trunc(tokens.output));
  const reasoning = Math.max(0, Math.trunc(tokens.reasoning));
  const cacheRead = Math.max(0, Math.trunc(tokens.cacheRead));
  const cacheWrite = Math.max(0, Math.trunc(tokens.cacheWrite));
  const promptTokens = input + cacheRead + cacheWrite;
  const completionTokens = output + reasoning;
  const totalTokens = promptTokens + completionTokens;
  if (totalTokens === 0 && cacheRead === 0 && cacheWrite === 0) return null;

  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    ...(cacheRead > 0 || cacheWrite > 0
      ? {
          prompt_tokens_details: {
            ...(cacheRead > 0 ? { cached_tokens: cacheRead } : {}),
            ...(cacheWrite > 0 ? { cache_write_tokens: cacheWrite } : {}),
          },
          ...(cacheRead > 0 ? { cache_read_input_tokens: cacheRead } : {}),
          ...(cacheWrite > 0 ? { cache_creation_input_tokens: cacheWrite } : {}),
        }
      : {}),
    ...(reasoning > 0 ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
  };
}

function extractTokenCounts(raw: unknown): OpenCodeTokenCounts | null {
  const obj = object(raw);
  if (Object.keys(obj).length === 0) return null;
  const cache = object(obj.cache);
  const input = finiteNumber(obj.input, 0);
  const output = finiteNumber(obj.output, 0);
  const reasoning = finiteNumber(obj.reasoning, 0);
  const cacheRead = finiteNumber(cache.read, 0);
  const cacheWrite = finiteNumber(cache.write, 0);
  if (input === 0 && output === 0 && reasoning === 0 && cacheRead === 0 && cacheWrite === 0) {
    return null;
  }
  return { input, output, reasoning, cacheRead, cacheWrite };
}

function sessionIdentity(row: {
  schema: OpenCodeSchemaVersion;
  id: string;
  timeUpdated: number;
  messageCount: number;
  maxMsgUpdated: number;
  tokensInput: number;
  tokensOutput: number;
  tokensReasoning: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
  title: string | null;
}): string {
  const titleDigest = row.title
    ? createHash('sha256').update(row.title).digest('hex').slice(0, 8)
    : '';
  return [
    row.schema,
    row.id,
    row.timeUpdated,
    row.messageCount,
    row.maxMsgUpdated,
    row.tokensInput,
    row.tokensOutput,
    row.tokensReasoning,
    row.tokensCacheRead,
    row.tokensCacheWrite,
    titleDigest,
  ].join(':');
}

function sessionSyntheticSize(row: {
  messageCount: number;
  tokensInput: number;
  tokensOutput: number;
  tokensReasoning: number;
}): number {
  return (
    Math.max(0, Math.trunc(row.messageCount)) +
    Math.max(0, Math.trunc(row.tokensInput)) +
    Math.max(0, Math.trunc(row.tokensOutput)) +
    Math.max(0, Math.trunc(row.tokensReasoning))
  );
}

function candidateDbFilesInDir(
  resolvedRoot: string,
  env: NodeJS.ProcessEnv,
  strict = false,
  onPartial?: () => void,
): string[] {
  const names = new Set<string>();
  const explicitDb = env.OPENCODE_DB?.trim();
  if (explicitDb && explicitDb !== ':memory:') {
    const resolvedExplicit = isAbsolute(explicitDb)
      ? resolve(explicitDb)
      : resolve(resolvedRoot, explicitDb);
    if (dirname(resolvedExplicit) === resolvedRoot) {
      names.add(basename(resolvedExplicit));
    }
  }
  try {
    for (const entry of readdirSync(resolvedRoot, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      if (
        entry.name === OPENCODE_DB_FILENAME ||
        /^opencode-[a-zA-Z0-9._-]+\.db$/u.test(entry.name)
      ) {
        names.add(entry.name);
      }
    }
  } catch (error) {
    if (!isMissingPathError(error)) {
      if (strict) throw error;
      onPartial?.();
    }
    // Directory missing or unreadable.
  }
  return [...names].sort((a, b) => {
    if (a === OPENCODE_DB_FILENAME) return -1;
    if (b === OPENCODE_DB_FILENAME) return 1;
    return a.localeCompare(b);
  });
}

/**
 * Discover all OpenCode sessions (V2 `session_v2` and legacy V1 `session`) across configured data
 * roots in strict read-only mode. Each session gets its own per-session identity/size/mtimeMs so
 * writes to one session never invalidate or resurrect unrelated sessions.
 */
export async function discoverOpenCodeSessionArtifacts(
  roots: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  options?: AgentDiscoverOptions,
): Promise<{
  artifacts: OpenCodeSessionArtifact[];
  missingRoots: string[];
  partialRoots?: string[];
}> {
  const strict = options?.strict === true;
  const artifacts: OpenCodeSessionArtifact[] = [];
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

    const onRootPartial = () => markPartial(root, resolvedRoot);
    for (const dbName of candidateDbFilesInDir(resolvedRoot, env, strict, onRootPartial)) {
      const dbPath = join(resolvedRoot, dbName);
      let dbRealPath: string;
      try {
        const dbStat = await lstat(dbPath);
        if (!dbStat.isFile() || dbStat.isSymbolicLink()) continue;
        dbRealPath = await realpath(dbPath);
        if (!isInsideRoot(resolvedRoot, dbRealPath)) continue;
      } catch (error) {
        if (isMissingPathError(error)) continue;
        if (strict) throw error;
        onRootPartial();
        continue;
      }
      if (seenDbPaths.has(dbRealPath)) continue;
      seenDbPaths.add(dbRealPath);

      let db: DatabaseSync | undefined;
      try {
        db = openOpenCodeDbReadOnly(dbRealPath);
        const seenInDb = new Set<string>();

        // 1. V2 schema (`session_v2` + `session_message`)
        if (hasTable(db, 'session_v2')) {
          const cols = tableColumns(db, 'session_v2');
          if (cols.has('id')) {
            const col = (name: string, fallbackSql = 'NULL') =>
              cols.has(name) ? name : fallbackSql;
            const msgStats = new Map<string, { count: number; maxUpdated: number }>();
            if (hasTable(db, 'session_message')) {
              const statRows = db
                .prepare(
                  `SELECT session_id, COUNT(*) AS cnt, MAX(time_updated) AS max_u
                     FROM session_message
                    GROUP BY session_id`,
                )
                .all() as Array<Record<string, unknown>>;
              for (const s of statRows) {
                const sid = nonblankString(s.session_id);
                if (sid) {
                  msgStats.set(sid, {
                    count: Math.trunc(finiteNumber(s.cnt, 0)),
                    maxUpdated: normalizeTimestampMs(optionalNumber(s.max_u)),
                  });
                }
              }
            }

            const rows = db
              .prepare(
                `SELECT
                  id,
                  ${col('title')} AS title,
                  ${col('tokens_input', '0')} AS tokens_input,
                  ${col('tokens_output', '0')} AS tokens_output,
                  ${col('tokens_reasoning', '0')} AS tokens_reasoning,
                  ${col('tokens_cache_read', '0')} AS tokens_cache_read,
                  ${col('tokens_cache_write', '0')} AS tokens_cache_write,
                  ${col('time_created', '0')} AS time_created,
                  ${col('time_updated', '0')} AS time_updated
                FROM session_v2
                ORDER BY COALESCE(${col('time_updated', '0')}, ${col('time_created', '0')}, 0) DESC, id ASC`,
              )
              .all() as Array<Record<string, unknown>>;

            for (const row of rows) {
              const sessionId = nonblankString(row.id);
              if (!sessionId) continue;
              seenInDb.add(sessionId);
              const stats = msgStats.get(sessionId);
              const timeUpdated = Math.max(
                normalizeTimestampMs(optionalNumber(row.time_updated)),
                normalizeTimestampMs(optionalNumber(row.time_created)),
                stats?.maxUpdated ?? 0,
              );
              const tokensInput = Math.trunc(finiteNumber(row.tokens_input, 0));
              const tokensOutput = Math.trunc(finiteNumber(row.tokens_output, 0));
              const tokensReasoning = Math.trunc(finiteNumber(row.tokens_reasoning, 0));
              const tokensCacheRead = Math.trunc(finiteNumber(row.tokens_cache_read, 0));
              const tokensCacheWrite = Math.trunc(finiteNumber(row.tokens_cache_write, 0));
              const messageCount = stats?.count ?? 0;
              const title = nonblankString(row.title);

              artifacts.push({
                root,
                resolvedRoot,
                path: dbRealPath,
                dir: resolvedRoot,
                dbName,
                schema: 'v2',
                sessionId,
                identity: sessionIdentity({
                  schema: 'v2',
                  id: sessionId,
                  timeUpdated,
                  messageCount,
                  maxMsgUpdated: stats?.maxUpdated ?? 0,
                  tokensInput,
                  tokensOutput,
                  tokensReasoning,
                  tokensCacheRead,
                  tokensCacheWrite,
                  title,
                }),
                size: sessionSyntheticSize({
                  messageCount,
                  tokensInput,
                  tokensOutput,
                  tokensReasoning,
                }),
                mtimeMs: timeUpdated,
              });
            }
          }
        }

        // 2. Legacy V1 schema (`session` + `message` + `part`) for unmigrated sessions
        if (hasTable(db, 'session')) {
          const cols = tableColumns(db, 'session');
          if (cols.has('id')) {
            const col = (name: string, fallbackSql = 'NULL') =>
              cols.has(name) ? name : fallbackSql;
            const msgStats = new Map<string, { count: number; maxUpdated: number }>();
            if (hasTable(db, 'message')) {
              const mCols = tableColumns(db, 'message');
              const maxExpr = mCols.has('time_updated')
                ? 'MAX(time_updated)'
                : mCols.has('time_created')
                  ? 'MAX(time_created)'
                  : '0';
              const statRows = db
                .prepare(
                  `SELECT session_id, COUNT(*) AS cnt, ${maxExpr} AS max_u
                     FROM message
                    GROUP BY session_id`,
                )
                .all() as Array<Record<string, unknown>>;
              for (const s of statRows) {
                const sid = nonblankString(s.session_id);
                if (sid) {
                  msgStats.set(sid, {
                    count: Math.trunc(finiteNumber(s.cnt, 0)),
                    maxUpdated: normalizeTimestampMs(optionalNumber(s.max_u)),
                  });
                }
              }
            }

            const rows = db
              .prepare(
                `SELECT
                  id,
                  ${col('title')} AS title,
                  ${col('time_created', '0')} AS time_created,
                  ${col('time_updated', '0')} AS time_updated
                FROM session
                ORDER BY COALESCE(${col('time_updated', '0')}, ${col('time_created', '0')}, 0) DESC, id ASC`,
              )
              .all() as Array<Record<string, unknown>>;

            for (const row of rows) {
              const sessionId = nonblankString(row.id);
              if (!sessionId || seenInDb.has(sessionId)) continue;
              const stats = msgStats.get(sessionId);
              const timeUpdated = Math.max(
                normalizeTimestampMs(optionalNumber(row.time_updated)),
                normalizeTimestampMs(optionalNumber(row.time_created)),
                stats?.maxUpdated ?? 0,
              );
              const messageCount = stats?.count ?? 0;
              const title = nonblankString(row.title);

              artifacts.push({
                root,
                resolvedRoot,
                path: dbRealPath,
                dir: resolvedRoot,
                dbName,
                schema: 'v1',
                sessionId,
                identity: sessionIdentity({
                  schema: 'v1',
                  id: sessionId,
                  timeUpdated,
                  messageCount,
                  maxMsgUpdated: stats?.maxUpdated ?? 0,
                  tokensInput: 0,
                  tokensOutput: 0,
                  tokensReasoning: 0,
                  tokensCacheRead: 0,
                  tokensCacheWrite: 0,
                  title,
                }),
                size: sessionSyntheticSize({
                  messageCount,
                  tokensInput: 0,
                  tokensOutput: 0,
                  tokensReasoning: 0,
                }),
                mtimeMs: timeUpdated,
              });
            }
          }
        }
      } catch (error) {
        if (isMissingPathError(error)) continue;
        if (strict) throw error;
        onRootPartial();
      } finally {
        db?.close();
      }
    }
  }

  return {
    artifacts,
    missingRoots,
    ...(partialRootSet.size > 0 ? { partialRoots: [...partialRootSet] } : {}),
  };
}

function formatV2ToolResultContent(state: Record<string, unknown>): {
  output: string | null;
  error: string | null;
} {
  const status = nonblankString(state.status) ?? '';
  if (status === 'error') {
    const errObj = object(state.error);
    const errMsg =
      nonblankString(errObj.message) ??
      nonblankString(state.error) ??
      (Object.keys(errObj).length > 0 ? JSON.stringify(errObj) : 'Tool execution failed');
    return { output: null, error: errMsg };
  }
  if (Array.isArray(state.content)) {
    const chunks: string[] = [];
    for (const item of state.content) {
      const part = object(item);
      if (part.type === 'text' && typeof part.text === 'string') {
        chunks.push(part.text);
      } else if (part.type === 'file') {
        const label = nonblankString(part.name) ?? nonblankString(part.mime) ?? 'file';
        chunks.push(`[attachment: ${label}]`);
      } else if (Object.keys(part).length > 0) {
        chunks.push(JSON.stringify(part));
      }
    }
    return { output: chunks.join('\n'), error: null };
  }
  if (typeof state.output === 'string') {
    return { output: state.output, error: null };
  }
  return { output: null, error: null };
}

function readV2Session(db: DatabaseSync, sessionId: string): OpenCodeParsedSession | null {
  if (!hasTable(db, 'session_v2')) return null;
  const cols = tableColumns(db, 'session_v2');
  const col = (name: string, fallbackSql = 'NULL') => (cols.has(name) ? name : fallbackSql);

  const row = db
    .prepare(
      `SELECT
        id,
        ${col('parent_id')} AS parent_id,
        ${col('directory')} AS directory,
        ${col('title')} AS title,
        ${col('agent')} AS agent,
        ${col('model')} AS model,
        ${col('cost', '0')} AS cost,
        ${col('tokens_input', '0')} AS tokens_input,
        ${col('tokens_output', '0')} AS tokens_output,
        ${col('tokens_reasoning', '0')} AS tokens_reasoning,
        ${col('tokens_cache_read', '0')} AS tokens_cache_read,
        ${col('tokens_cache_write', '0')} AS tokens_cache_write,
        ${col('time_created', '0')} AS time_created,
        ${col('time_updated', '0')} AS time_updated
      FROM session_v2
      WHERE id = ?`,
    )
    .get(sessionId) as Record<string, unknown> | undefined;

  if (!row) return null;

  const sessionModel = parseJsonObject(row.model);
  const session: OpenCodeSessionRowData = {
    id: sessionId,
    schema: 'v2',
    parentId: nonblankString(row.parent_id),
    directory: nonblankString(row.directory),
    title: nonblankString(row.title),
    agent: nonblankString(row.agent),
    modelId: nonblankString(sessionModel.id),
    providerId: nonblankString(sessionModel.providerID),
    cost: finiteNumber(row.cost, 0),
    tokens: {
      input: Math.trunc(finiteNumber(row.tokens_input, 0)),
      output: Math.trunc(finiteNumber(row.tokens_output, 0)),
      reasoning: Math.trunc(finiteNumber(row.tokens_reasoning, 0)),
      cacheRead: Math.trunc(finiteNumber(row.tokens_cache_read, 0)),
      cacheWrite: Math.trunc(finiteNumber(row.tokens_cache_write, 0)),
    },
    timeCreated: normalizeTimestampMs(optionalNumber(row.time_created)),
    timeUpdated: normalizeTimestampMs(optionalNumber(row.time_updated)),
  };

  const partsByMessage = new Map<string, Record<string, unknown>[]>();
  if (hasTable(db, 'session_part')) {
    const partRows = db
      .prepare(
        `SELECT message_id, type, data
           FROM session_part
          WHERE session_id = ?
          ORDER BY message_id ASC, ordinal ASC`,
      )
      .all(sessionId) as Array<Record<string, unknown>>;
    for (const p of partRows) {
      const msgId = nonblankString(p.message_id);
      if (!msgId) continue;
      const parsed = parseJsonObject(p.data);
      if (!parsed.type && typeof p.type === 'string') parsed.type = p.type;
      const list = partsByMessage.get(msgId);
      if (list) list.push(parsed);
      else partsByMessage.set(msgId, [parsed]);
    }
  }

  const messages: OpenCodeMessageData[] = [];
  const warnings: string[] = [];
  if (hasTable(db, 'session_message')) {
    const msgRows = db
      .prepare(
        `SELECT id, type, seq, time_created, time_updated, data
           FROM session_message
          WHERE session_id = ?
          ORDER BY seq ASC, time_created ASC, id ASC`,
      )
      .all(sessionId) as Array<Record<string, unknown>>;

    for (const m of msgRows) {
      const id = nonblankString(m.id);
      const rawType = nonblankString(m.type);
      if (!id || !rawType) continue;
      const seq = Math.trunc(finiteNumber(m.seq, messages.length + 1));
      const data = parseJsonObject(m.data);
      const dataTime = object(data.time);
      const timeCreated =
        normalizeTimestampMs(optionalNumber(dataTime.created)) ||
        normalizeTimestampMs(optionalNumber(m.time_created));
      const timeCompleted =
        normalizeTimestampMs(optionalNumber(dataTime.completed)) ||
        normalizeTimestampMs(optionalNumber(m.time_updated)) ||
        null;

      if (rawType === 'user') {
        const textParts: string[] = [];
        if (typeof data.text === 'string' && data.text) textParts.push(data.text);
        if (Array.isArray(data.files)) {
          for (const f of data.files) {
            const fileObj = object(f);
            const label = nonblankString(fileObj.name) ?? nonblankString(fileObj.mime);
            if (label) textParts.push(`[file: ${label}]`);
          }
        }
        messages.push({
          id,
          seq,
          type: 'user',
          timeCreated,
          timeCompleted,
          text: textParts.join('\n'),
          reasoning: null,
          toolCalls: [],
          modelId: null,
          providerId: null,
          finish: null,
          error: null,
          tokens: null,
          compactionSummary: null,
        });
        continue;
      }

      if (rawType === 'synthetic' || rawType === 'system') {
        const text = typeof data.text === 'string' ? data.text : '';
        if (!text) continue;
        messages.push({
          id,
          seq,
          type: rawType,
          timeCreated,
          timeCompleted,
          text,
          reasoning: null,
          toolCalls: [],
          modelId: null,
          providerId: null,
          finish: null,
          error: null,
          tokens: null,
          compactionSummary: null,
        });
        continue;
      }

      if (rawType === 'compaction') {
        if (data.status === 'completed' && typeof data.summary === 'string' && data.summary) {
          const modelObj = object(data.model);
          messages.push({
            id,
            seq,
            type: 'compaction',
            timeCreated,
            timeCompleted,
            text: data.summary,
            reasoning: null,
            toolCalls: [],
            modelId: nonblankString(modelObj.id),
            providerId: nonblankString(modelObj.providerID),
            finish: null,
            error: null,
            tokens: extractTokenCounts(data.tokens),
            compactionSummary: data.summary,
          });
        }
        continue;
      }

      if (rawType === 'assistant') {
        const splitParts = partsByMessage.get(id) ?? [];
        const inlineParts = Array.isArray(data.content)
          ? data.content.map((entry) => object(entry))
          : [];
        const allParts = [...splitParts, ...inlineParts];

        const textChunks: string[] = [];
        const reasoningChunks: string[] = [];
        const toolCalls: OpenCodeToolCallData[] = [];

        for (const part of allParts) {
          const pType = nonblankString(part.type);
          if (pType === 'text' && typeof part.text === 'string' && part.text) {
            textChunks.push(part.text);
          } else if (pType === 'reasoning' && typeof part.text === 'string' && part.text) {
            reasoningChunks.push(part.text);
          } else if (pType === 'tool') {
            const callId = nonblankString(part.id) ?? `call_${toolCalls.length + 1}`;
            const name = nonblankString(part.name);
            if (!name) continue;
            const state = object(part.state);
            const rawInput = state.input;
            const input =
              rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
                ? (rawInput as Record<string, unknown>)
                : typeof rawInput === 'string' && rawInput.trim()
                  ? parseJsonObject(rawInput)
                  : {};
            const { output, error } = formatV2ToolResultContent(state);
            toolCalls.push({
              id: callId,
              name,
              input,
              status: nonblankString(state.status) ?? 'completed',
              output,
              error,
            });
          }
        }

        const modelObj = object(data.model);
        const errObj = object(data.error);
        const errorText =
          nonblankString(errObj.message) ??
          nonblankString(errObj.type) ??
          nonblankString(data.error);

        messages.push({
          id,
          seq,
          type: 'assistant',
          timeCreated,
          timeCompleted,
          text: textChunks.join('\n'),
          reasoning: reasoningChunks.length > 0 ? reasoningChunks.join('\n') : null,
          toolCalls,
          modelId: nonblankString(modelObj.id),
          providerId: nonblankString(modelObj.providerID),
          finish: nonblankString(data.finish),
          error: errorText,
          tokens: extractTokenCounts(data.tokens),
          compactionSummary: null,
        });
      }
    }
  }

  return { session, messages, warnings };
}

function readV1Session(db: DatabaseSync, sessionId: string): OpenCodeParsedSession | null {
  if (!hasTable(db, 'session')) return null;
  const cols = tableColumns(db, 'session');
  const col = (name: string, fallbackSql = 'NULL') => (cols.has(name) ? name : fallbackSql);

  const row = db
    .prepare(
      `SELECT
        id,
        ${col('parent_id')} AS parent_id,
        ${col('directory')} AS directory,
        ${col('title')} AS title,
        ${col('time_created', '0')} AS time_created,
        ${col('time_updated', '0')} AS time_updated
      FROM session
      WHERE id = ?`,
    )
    .get(sessionId) as Record<string, unknown> | undefined;

  if (!row) return null;

  const partsByMessage = new Map<string, Record<string, unknown>[]>();
  if (hasTable(db, 'part')) {
    const partRows = db
      .prepare(
        `SELECT id, message_id, time_created, data
           FROM part
          WHERE session_id = ?
          ORDER BY time_created ASC, id ASC`,
      )
      .all(sessionId) as Array<Record<string, unknown>>;
    for (const p of partRows) {
      const msgId = nonblankString(p.message_id);
      if (!msgId) continue;
      const parsed = parseJsonObject(p.data);
      const list = partsByMessage.get(msgId);
      if (list) list.push(parsed);
      else partsByMessage.set(msgId, [parsed]);
    }
  }

  const messages: OpenCodeMessageData[] = [];
  const warnings: string[] = [];
  let totalInput = 0;
  let totalOutput = 0;
  let totalReasoning = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalCost = 0;
  let lastModelId: string | null = null;
  let lastProviderId: string | null = null;

  if (hasTable(db, 'message')) {
    const msgRows = db
      .prepare(
        `SELECT id, time_created, time_updated, data
           FROM message
          WHERE session_id = ?
          ORDER BY time_created ASC, id ASC`,
      )
      .all(sessionId) as Array<Record<string, unknown>>;

    let seq = 0;
    for (const m of msgRows) {
      const id = nonblankString(m.id);
      if (!id) continue;
      seq += 1;
      const data = parseJsonObject(m.data);
      const role = nonblankString(data.role);
      const dataTime = object(data.time);
      const timeCreated =
        normalizeTimestampMs(optionalNumber(dataTime.created)) ||
        normalizeTimestampMs(optionalNumber(m.time_created));
      const timeCompleted =
        normalizeTimestampMs(optionalNumber(dataTime.completed)) ||
        normalizeTimestampMs(optionalNumber(m.time_updated)) ||
        null;
      const parts = partsByMessage.get(id) ?? [];

      if (role === 'user') {
        const textChunks: string[] = [];
        for (const p of parts) {
          if (p.type === 'text' && typeof p.text === 'string' && p.text) {
            textChunks.push(p.text);
          } else if (p.type === 'file') {
            const label = nonblankString(p.filename) ?? nonblankString(p.mime);
            if (label) textChunks.push(`[file: ${label}]`);
          }
        }
        const sysPrompt = nonblankString(data.system);
        if (sysPrompt && messages.length === 0) {
          messages.push({
            id: `${id}:system`,
            seq: seq * 10 - 1,
            type: 'system',
            timeCreated,
            timeCompleted,
            text: sysPrompt,
            reasoning: null,
            toolCalls: [],
            modelId: null,
            providerId: null,
            finish: null,
            error: null,
            tokens: null,
            compactionSummary: null,
          });
        }
        messages.push({
          id,
          seq: seq * 10,
          type: 'user',
          timeCreated,
          timeCompleted,
          text: textChunks.join('\n'),
          reasoning: null,
          toolCalls: [],
          modelId: null,
          providerId: null,
          finish: null,
          error: null,
          tokens: null,
          compactionSummary: null,
        });
        continue;
      }

      if (role === 'assistant') {
        const textChunks: string[] = [];
        const reasoningChunks: string[] = [];
        const toolCalls: OpenCodeToolCallData[] = [];
        let isCompaction = data.summary === true;

        for (const p of parts) {
          const pType = nonblankString(p.type);
          if (pType === 'text' && typeof p.text === 'string' && p.text) {
            textChunks.push(p.text);
          } else if (pType === 'reasoning' && typeof p.text === 'string' && p.text) {
            reasoningChunks.push(p.text);
          } else if (pType === 'compaction') {
            isCompaction = true;
          } else if (pType === 'tool') {
            const callId = nonblankString(p.callID) ?? `call_${toolCalls.length + 1}`;
            const name = nonblankString(p.tool);
            if (!name) continue;
            const state = object(p.state);
            const rawInput = state.input;
            const input =
              rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
                ? (rawInput as Record<string, unknown>)
                : {};
            const status = nonblankString(state.status) ?? 'completed';
            toolCalls.push({
              id: callId,
              name,
              input,
              status,
              output: typeof state.output === 'string' ? state.output : null,
              error: typeof state.error === 'string' ? state.error : null,
            });
          }
        }

        const modelId = nonblankString(data.modelID);
        const providerId = nonblankString(data.providerID);
        if (modelId) lastModelId = modelId;
        if (providerId) lastProviderId = providerId;
        const tokens = extractTokenCounts(data.tokens);
        if (tokens) {
          totalInput += tokens.input;
          totalOutput += tokens.output;
          totalReasoning += tokens.reasoning;
          totalCacheRead += tokens.cacheRead;
          totalCacheWrite += tokens.cacheWrite;
        }
        totalCost += finiteNumber(data.cost, 0);

        const errObj = object(data.error);
        const errData = object(errObj.data);
        const errorText =
          nonblankString(errData.message) ??
          nonblankString(errObj.name) ??
          nonblankString(data.error);

        const text = textChunks.join('\n');
        if (isCompaction && text) {
          messages.push({
            id,
            seq: seq * 10,
            type: 'compaction',
            timeCreated,
            timeCompleted,
            text,
            reasoning: null,
            toolCalls: [],
            modelId,
            providerId,
            finish: null,
            error: null,
            tokens,
            compactionSummary: text,
          });
          continue;
        }

        messages.push({
          id,
          seq: seq * 10,
          type: 'assistant',
          timeCreated,
          timeCompleted,
          text,
          reasoning: reasoningChunks.length > 0 ? reasoningChunks.join('\n') : null,
          toolCalls,
          modelId,
          providerId,
          finish: nonblankString(data.finish),
          error: errorText,
          tokens,
          compactionSummary: null,
        });
      }
    }
  }

  return {
    session: {
      id: sessionId,
      schema: 'v1',
      parentId: nonblankString(row.parent_id),
      directory: nonblankString(row.directory),
      title: nonblankString(row.title),
      agent: null,
      modelId: lastModelId,
      providerId: lastProviderId,
      cost: totalCost,
      tokens: {
        input: totalInput,
        output: totalOutput,
        reasoning: totalReasoning,
        cacheRead: totalCacheRead,
        cacheWrite: totalCacheWrite,
      },
      timeCreated: normalizeTimestampMs(optionalNumber(row.time_created)),
      timeUpdated: normalizeTimestampMs(optionalNumber(row.time_updated)),
    },
    messages,
    warnings,
  };
}

/**
 * Read a single OpenCode session (V2 or V1 schema) from `opencode.db` strictly in read-only mode.
 */
export function readOpenCodeSqliteSession(
  dbPath: string,
  sessionId: string,
  preferredSchema?: OpenCodeSchemaVersion,
): OpenCodeParsedSession | null {
  const db = openOpenCodeDbReadOnly(dbPath);
  try {
    if (preferredSchema === 'v1') {
      return readV1Session(db, sessionId) ?? readV2Session(db, sessionId);
    }
    return readV2Session(db, sessionId) ?? readV1Session(db, sessionId);
  } finally {
    db.close();
  }
}

export function deterministicOpenCodeHistoryId(sessionId: string, messageId: string): string {
  const bytes = createHash('sha256')
    .update(`opencode-history\0${sessionId}\0${messageId}`)
    .digest()
    .subarray(0, 16);
  const b6 = bytes[6] ?? 0;
  const b8 = bytes[8] ?? 0;
  bytes[6] = (b6 & 0x0f) | 0x50;
  bytes[8] = (b8 & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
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

/**
 * Reconstruct chronological Context Loom `CanonicalTurn`s from a parsed OpenCode SQLite session.
 */
export function reconstructOpenCodeSession(
  parsed: OpenCodeParsedSession,
  sourceId: string,
): OpenCodeReconstructedSession {
  const { session, messages, warnings } = parsed;
  const sessionId = session.id;
  const parentSession = session.parentId;
  const origin = parentSession ? 'subagent' : null;
  const sessionName = session.title;

  const userMessagesForTitle = messages
    .filter((m) => m.type === 'user' && m.text)
    .map((m) => ({ role: 'user', content: m.text }));
  const firstUser = firstUserTitle(userMessagesForTitle);

  let systemUnits: HashedUnit[] = [];
  let contextUnits: HashedUnit[] = [];
  const turns: CanonicalTurn[] = [];
  let maxTimeMs = Math.max(session.timeCreated, session.timeUpdated);
  let lastModel = session.modelId;
  let lastProvider = session.providerId;
  let turnIndex = 0;

  let summedInput = 0;
  let summedOutput = 0;
  let summedReasoning = 0;
  let summedCacheRead = 0;
  let summedCacheWrite = 0;

  for (const msg of messages) {
    const msgTimeMs = Math.max(msg.timeCreated, msg.timeCompleted ?? 0);
    if (msgTimeMs > maxTimeMs) maxTimeMs = msgTimeMs;

    if (msg.type === 'system') {
      const unit = hashMessageUnit({ role: 'system', content: msg.text });
      systemUnits = [...systemUnits, unit];
      contextUnits.push(unit);
      continue;
    }

    if (msg.type === 'user' || msg.type === 'synthetic') {
      contextUnits.push(hashMessageUnit({ role: 'user', content: msg.text }));
      continue;
    }

    if (msg.type === 'compaction' && msg.compactionSummary) {
      const summaryUnit = hashMessageUnit({ role: 'user', content: msg.compactionSummary });
      contextUnits = [...systemUnits, summaryUnit];
      continue;
    }

    if (msg.type !== 'assistant') continue;

    turnIndex += 1;
    const model = msg.modelId ?? lastModel;
    const provider = msg.providerId ?? lastProvider;
    if (msg.modelId) lastModel = msg.modelId;
    if (msg.providerId) lastProvider = msg.providerId;

    const assistantMsg: Record<string, unknown> = {
      role: 'assistant',
      content: msg.text,
    };
    if (msg.reasoning) {
      assistantMsg.reasoning_content = msg.reasoning;
    }
    if (msg.toolCalls.length > 0) {
      assistantMsg.tool_calls = msg.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: {
          name: tc.name,
          arguments: JSON.stringify(tc.input),
        },
      }));
    }

    if (msg.tokens) {
      summedInput += msg.tokens.input;
      summedOutput += msg.tokens.output;
      summedReasoning += msg.tokens.reasoning;
      summedCacheRead += msg.tokens.cacheRead;
      summedCacheWrite += msg.tokens.cacheWrite;
    }
    const turnUsage = normalizeOpenCodeUsage(msg.tokens);

    const unitHashes = {
      messages: contextUnits.map((u) => u.hash),
      tools: [] as string[],
    };
    const request: RequestBody = {
      ...(model ? { model } : {}),
      messages: contextUnits.map((u) => u.value),
    };
    const createdAtMs = msg.timeCreated > 0 ? msg.timeCreated : maxTimeMs || Date.now();
    const createdAt = new Date(createdAtMs).toISOString();
    const hasError = Boolean(msg.error);
    const interrupted = !hasError && msg.timeCompleted === null && !msg.finish;
    const status: 'complete' | 'error' | 'interrupted' = hasError
      ? 'error'
      : interrupted
        ? 'interrupted'
        : 'complete';

    const response = {
      messages: [assistantMsg],
      model,
      responseId: null,
      usage: turnUsage,
      complete: status === 'complete',
      parseError: false,
      upstreamError: msg.error ?? (interrupted ? 'OpenCode turn did not complete' : null),
    };
    const responseHash = createHash('sha256').update(JSON.stringify(response)).digest('hex');
    const contentHash = createHash('sha256')
      .update(
        JSON.stringify({
          request: { ...(model ? { model } : {}), ...unitHashes },
          response: responseHash,
          createdAt,
          provider,
          status,
        }),
      )
      .digest('hex');

    turns.push({
      id: deterministicOpenCodeHistoryId(sessionId, msg.id),
      agent: 'opencode',
      sourceId,
      sessionId,
      seq: msg.seq,
      turn: turnIndex,
      step: null,
      createdAt,
      contentHash,
      unitHashes,
      request,
      response,
      status,
      summary: {
        source: 'opencode-history',
        client: 'opencode',
        ...(provider ? { provider } : {}),
        ...(session.directory ? { cwd: session.directory } : {}),
        ...(origin ? { origin } : {}),
        ...(parentSession ? { parentSession } : {}),
        ...(sessionName ? { sessionName } : {}),
        ...(firstUser ? { firstUser } : {}),
        ...(model ? { model } : {}),
        responseId: null,
        responseModel: model,
        usage: turnUsage,
        complete: status === 'complete',
        agentHistory: {
          agent: 'opencode',
          sourceId,
          seq: msg.seq,
          turn: turnIndex,
          contentHash,
          reconstructed: true,
        },
      },
    });

    contextUnits.push(hashMessageUnit(assistantMsg));
    for (const tc of msg.toolCalls) {
      if (tc.status === 'completed' || tc.status === 'error') {
        const toolContent = tc.error ? `Error: ${tc.error}` : (tc.output ?? '');
        contextUnits.push(
          hashMessageUnit({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.name,
            content: toolContent,
          }),
        );
      }
    }
  }

  const sessionTotalSum =
    session.tokens.input +
    session.tokens.output +
    session.tokens.reasoning +
    session.tokens.cacheRead +
    session.tokens.cacheWrite;
  const finalTokens: OpenCodeTokenCounts =
    sessionTotalSum > 0
      ? session.tokens
      : {
          input: summedInput,
          output: summedOutput,
          reasoning: summedReasoning,
          cacheRead: summedCacheRead,
          cacheWrite: summedCacheWrite,
        };
  const normalizedTotals = normalizeOpenCodeUsage(finalTokens);
  const hasTotals = normalizedTotals !== null;

  return {
    sessionId,
    sessionName,
    firstUser,
    cwd: session.directory,
    origin,
    parentSession,
    lastModel,
    lastProvider,
    updatedAt: new Date(maxTimeMs > 0 ? maxTimeMs : Date.now()).toISOString(),
    replies: turns.length,
    inputTokens: hasTotals ? finalTokens.input : null,
    outputTokens: hasTotals ? finalTokens.output + finalTokens.reasoning : null,
    cacheReadTokens: hasTotals ? finalTokens.cacheRead : null,
    cacheWriteTokens: hasTotals ? finalTokens.cacheWrite : null,
    totalTokens:
      normalizedTotals && typeof normalizedTotals.total_tokens === 'number'
        ? normalizedTotals.total_tokens
        : null,
    turns,
    truncated: false,
    warnings,
  };
}
