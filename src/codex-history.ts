import { createHash } from 'node:crypto';
import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type AgentDiscoverOptions,
  type CanonicalTurn,
  isMissingPathError,
} from './agent-history.ts';
import { getCodexHomeDir } from './codex-config.ts';
import { object } from './protocol.ts';
import { firstUserTitle } from './session-title.ts';
import type { RequestBody } from './storage-types.ts';

export const CODEX_STATE_DB_FILENAME = 'state_5.sqlite';
export const CODEX_THREAD_HISTORY_DB_FILENAME = 'thread_history_1.sqlite';
const MAX_CODEX_ROLLOUT_BYTES = 128 * 1024 * 1024;
const ROLLOUT_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/iu;

export type CodexHistoryBackend = 'jsonl' | 'sqlite';

export interface CodexStateThreadMeta {
  id: string;
  rolloutPath: string | null;
  title: string | null;
  name: string | null;
  firstUserMessage: string | null;
  cwd: string | null;
  modelProvider: string | null;
  source: string | null;
  parentThreadId: string | null;
  archived: boolean;
  tokensUsed: number | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CodexSessionArtifact {
  root: string;
  resolvedRoot: string;
  path: string;
  dir: string;
  backend: CodexHistoryBackend;
  sessionId: string;
  identity: string;
  size: number;
  mtimeMs: number;
}

export interface CodexParsedEvent {
  kind:
    | 'user'
    | 'developer'
    | 'system'
    | 'assistant'
    | 'reasoning'
    | 'tool_call'
    | 'tool_result'
    | 'compaction';
  timestamp: string | null;
  text: string;
  reasoning?: string | null;
  callId?: string | null;
  toolName?: string | null;
  toolArgs?: string | null;
  model?: string | null;
  usage?: CodexTokenUsage | null;
}

export interface CodexTokenUsage {
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
  reasoningOutput: number;
  total: number;
}

export interface CodexParsedSession {
  sessionId: string;
  cwd: string | null;
  sessionName: string | null;
  firstUserHint: string | null;
  origin: string | null;
  parentSession: string | null;
  modelProvider: string | null;
  lastModel: string | null;
  updatedAtMs: number;
  events: CodexParsedEvent[];
  lastUsage: CodexTokenUsage | null;
  totalTokensHint: number | null;
  truncated: boolean;
  warnings: string[];
}

export interface CodexReconstructedSession {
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

export function configuredCodexRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (candidate: string) => {
    const resolved = resolve(candidate);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  };

  push(getCodexHomeDir(env));
  for (const part of (env.LOOM_CODEX_SESSION_DIRS ?? '').split(delimiter)) {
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

function nonblankString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeEpochMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function openSqliteReadOnly(dbPath: string): DatabaseSync {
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

function parseOriginFromSource(source: unknown, parentThreadId: string | null): string | null {
  if (parentThreadId) return 'subagent';
  if (typeof source === 'string') {
    const lower = source.trim().toLowerCase();
    if (lower.includes('subagent') || lower.includes('sub_agent')) return 'subagent';
    return null;
  }
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    const rec = source as Record<string, unknown>;
    if ('subagent' in rec || 'SubAgent' in rec) return 'subagent';
  }
  return null;
}

function extractParentFromSource(source: unknown): string | null {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const rec = source as Record<string, unknown>;
  const sub = object(rec.subagent ?? rec.SubAgent);
  const spawn = object(sub.thread_spawn ?? sub.ThreadSpawn);
  return nonblankString(spawn.parent_thread_id);
}

/**
 * Read thread index metadata from `<codexRoot>/state_5.sqlite` (read-only, best-effort).
 */
export function readCodexStateMetaMap(codexRoot: string): Map<string, CodexStateThreadMeta> {
  const map = new Map<string, CodexStateThreadMeta>();
  const dbPath = join(codexRoot, CODEX_STATE_DB_FILENAME);
  if (!existsSync(dbPath)) return map;

  let db: DatabaseSync | undefined;
  try {
    db = openSqliteReadOnly(dbPath);
    if (!hasTable(db, 'threads')) return map;
    const cols = tableColumns(db, 'threads');

    const parentMap = new Map<string, string>();
    if (hasTable(db, 'thread_spawn_edges')) {
      const edgeCols = tableColumns(db, 'thread_spawn_edges');
      if (edgeCols.has('parent_thread_id') && edgeCols.has('child_thread_id')) {
        const edgeRows = db
          .prepare('SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges')
          .all() as Array<Record<string, unknown>>;
        for (const row of edgeRows) {
          const child = nonblankString(row.child_thread_id);
          const parent = nonblankString(row.parent_thread_id);
          if (child && parent) parentMap.set(child, parent);
        }
      }
    }

    const selectParts = [
      'id',
      cols.has('rollout_path') ? 'rollout_path' : 'NULL AS rollout_path',
      cols.has('title') ? 'title' : 'NULL AS title',
      cols.has('name') ? 'name' : 'NULL AS name',
      cols.has('first_user_message') ? 'first_user_message' : 'NULL AS first_user_message',
      cols.has('cwd') ? 'cwd' : 'NULL AS cwd',
      cols.has('model_provider') ? 'model_provider' : 'NULL AS model_provider',
      cols.has('source') ? 'source' : 'NULL AS source',
      cols.has('archived') ? 'archived' : '0 AS archived',
      cols.has('tokens_used') ? 'tokens_used' : 'NULL AS tokens_used',
      cols.has('created_at') ? 'created_at' : '0 AS created_at',
      cols.has('updated_at') ? 'updated_at' : '0 AS updated_at',
    ];
    const rows = db.prepare(`SELECT ${selectParts.join(', ')} FROM threads`).all() as Array<
      Record<string, unknown>
    >;
    for (const row of rows) {
      const id = nonblankString(row.id);
      if (!id) continue;
      map.set(id, {
        id,
        rolloutPath: nonblankString(row.rollout_path),
        title: nonblankString(row.title),
        name: nonblankString(row.name),
        firstUserMessage: nonblankString(row.first_user_message),
        cwd: nonblankString(row.cwd),
        modelProvider: nonblankString(row.model_provider),
        source: nonblankString(row.source),
        parentThreadId: parentMap.get(id) ?? null,
        archived: Number(row.archived ?? 0) !== 0,
        tokensUsed: optionalNumber(row.tokens_used),
        createdAtMs: normalizeEpochMs(row.created_at),
        updatedAtMs: normalizeEpochMs(row.updated_at),
      });
    }
  } catch {
    // State DB is optional enrichment; ignore locked/corrupt/unreadable DBs.
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
  return map;
}

function collectRolloutFiles(
  baseDir: string,
  resolvedRoot: string,
  maxDepth = 5,
  strict = false,
  onPartial?: () => void,
): Array<{ path: string; dir: string; size: number; mtimeMs: number; ino: number; dev: number }> {
  const results: Array<{
    path: string;
    dir: string;
    size: number;
    mtimeMs: number;
    ino: number;
    dev: number;
  }> = [];
  if (!existsSync(baseDir)) return results;

  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: Dirent<string>[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (isMissingPathError(error)) return;
      if (strict) throw error;
      onPartial?.();
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath, depth + 1);
      } else if (
        entry.isFile() &&
        entry.name.startsWith('rollout-') &&
        entry.name.endsWith('.jsonl')
      ) {
        try {
          const st = statSync(fullPath);
          if (!isInsideRoot(resolvedRoot, fullPath)) continue;
          results.push({
            path: fullPath,
            dir,
            size: st.size,
            mtimeMs: st.mtimeMs,
            ino: st.ino,
            dev: st.dev,
          });
        } catch (error) {
          if (!isMissingPathError(error)) {
            if (strict) throw error;
            onPartial?.();
          }
          // Skip vanishing or unreadable files.
        }
      }
    }
  };

  visit(baseDir, 0);
  return results;
}

function extractSessionIdFromRolloutHeader(filePath: string): string | null {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const nl = raw.indexOf('\n');
    const firstLine = (nl >= 0 ? raw.slice(0, nl) : raw).trim();
    if (firstLine) {
      const parsed = object(JSON.parse(firstLine));
      if (parsed.type === 'session_meta') {
        const payload = object(parsed.payload);
        const id = nonblankString(payload.id);
        if (id) return id;
      }
    }
  } catch {
    // Fall back to filename UUID below.
  }
  const match = ROLLOUT_UUID_RE.exec(basename(filePath));
  if (match?.[1]) return match[1];
  return null;
}

function discoverThreadHistorySqliteIds(
  dbPath: string,
  strict = false,
  onPartial?: () => void,
): Array<{ threadId: string; itemCount: number; updatedAtMs: number }> {
  if (!existsSync(dbPath)) return [];
  let db: DatabaseSync | undefined;
  try {
    db = openSqliteReadOnly(dbPath);
    if (!hasTable(db, 'thread_items')) return [];
    const rows = db
      .prepare(
        `SELECT thread_id, COUNT(*) AS item_count, MAX(created_at_ms) AS max_ts
         FROM thread_items
         GROUP BY thread_id`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows
      .map((row) => ({
        threadId: nonblankString(row.thread_id) ?? '',
        itemCount: Math.max(0, Math.trunc(finiteNumber(row.item_count))),
        updatedAtMs: normalizeEpochMs(row.max_ts),
      }))
      .filter((entry) => entry.threadId.length > 0 && entry.itemCount > 0);
  } catch (error) {
    if (isMissingPathError(error)) return [];
    if (strict) throw error;
    onPartial?.();
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export async function discoverCodexSessionArtifacts(
  roots: readonly string[],
  options?: AgentDiscoverOptions,
): Promise<{
  artifacts: CodexSessionArtifact[];
  missingRoots: string[];
  partialRoots?: string[];
}> {
  const strict = options?.strict === true;
  const artifacts: CodexSessionArtifact[] = [];
  const missingRoots: string[] = [];
  const partialRootSet = new Set<string>();
  const seenResolvedRoots = new Set<string>();
  const markPartial = (root: string, resolvedRoot?: string) => {
    partialRootSet.add(root);
    if (resolvedRoot) partialRootSet.add(resolvedRoot);
  };

  for (const root of roots) {
    // Follow a configured root that is itself a symlink/junction; nested files and
    // directories are still checked without following links by collectRolloutFiles().
    let rootError = false;
    const st = await stat(root).catch((error) => {
      if (isMissingPathError(error)) return null;
      if (strict) throw error;
      rootError = true;
      markPartial(root);
      return null;
    });
    if (rootError) continue;
    if (!st?.isDirectory()) {
      missingRoots.push(root);
      continue;
    }
    const resolvedRoot = await realpath(root).catch((error) => {
      if (isMissingPathError(error)) return null;
      if (strict) throw error;
      rootError = true;
      markPartial(root);
      return null;
    });
    if (rootError) continue;
    if (!resolvedRoot) {
      missingRoots.push(root);
      continue;
    }
    if (seenResolvedRoots.has(resolvedRoot)) continue;
    seenResolvedRoots.add(resolvedRoot);

    const stateMeta = readCodexStateMetaMap(resolvedRoot);
    const seenSessionIds = new Set<string>();

    const scanDirs = [join(resolvedRoot, 'sessions'), join(resolvedRoot, 'archived_sessions')];
    const hasStandardSubdir = scanDirs.some((dir) => existsSync(dir));
    const targetDirs = hasStandardSubdir ? scanDirs : [resolvedRoot];
    const onRootPartial = () => markPartial(root, resolvedRoot);

    for (const dir of targetDirs) {
      for (const file of collectRolloutFiles(dir, resolvedRoot, 5, strict, onRootPartial)) {
        const sessionId =
          extractSessionIdFromRolloutHeader(file.path) ??
          `codex_${createHash('sha256').update(file.path).digest('hex').slice(0, 16)}`;
        if (seenSessionIds.has(sessionId)) continue;
        seenSessionIds.add(sessionId);

        const meta = stateMeta.get(sessionId);
        const metaFingerprint = meta
          ? `${meta.name ?? ''}:${meta.title ?? ''}:${meta.archived ? 1 : 0}:${meta.parentThreadId ?? ''}`
          : '';
        const metaHash = metaFingerprint
          ? createHash('sha256').update(metaFingerprint).digest('hex').slice(0, 8)
          : '0';
        artifacts.push({
          root,
          resolvedRoot,
          path: file.path,
          dir: file.dir,
          backend: 'jsonl',
          sessionId,
          identity: `jsonl:${file.dev}:${file.ino}:${metaHash}`,
          size: file.size,
          mtimeMs: Math.max(file.mtimeMs, meta?.updatedAtMs ?? 0),
        });
      }
    }

    const historyDbPath = join(resolvedRoot, CODEX_THREAD_HISTORY_DB_FILENAME);
    if (existsSync(historyDbPath)) {
      let dbStat: ReturnType<typeof lstatSync> | undefined;
      try {
        dbStat = lstatSync(historyDbPath);
      } catch (error) {
        if (!isMissingPathError(error)) {
          if (strict) throw error;
          onRootPartial();
        }
        dbStat = undefined;
      }
      if (
        dbStat?.isFile() &&
        !dbStat.isSymbolicLink() &&
        isInsideRoot(resolvedRoot, historyDbPath)
      ) {
        for (const row of discoverThreadHistorySqliteIds(historyDbPath, strict, onRootPartial)) {
          if (seenSessionIds.has(row.threadId)) continue;
          seenSessionIds.add(row.threadId);
          const meta = stateMeta.get(row.threadId);
          const updatedAtMs = Math.max(row.updatedAtMs, meta?.updatedAtMs ?? 0);
          artifacts.push({
            root,
            resolvedRoot,
            path: historyDbPath,
            dir: resolvedRoot,
            backend: 'sqlite',
            sessionId: row.threadId,
            identity: `sqlite:${row.threadId}:${row.itemCount}:${updatedAtMs}`,
            size: row.itemCount,
            mtimeMs: updatedAtMs,
          });
        }
      }
    }
  }

  return {
    artifacts,
    missingRoots,
    ...(partialRootSet.size > 0 ? { partialRoots: [...partialRootSet] } : {}),
  };
}

function extractResponsesContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part) parts.push(part);
      continue;
    }
    const item = object(part);
    const type = typeof item.type === 'string' ? item.type : '';
    if (
      type === 'input_text' ||
      type === 'output_text' ||
      type === 'text' ||
      type === 'summary_text' ||
      type === 'reasoning_text'
    ) {
      if (typeof item.text === 'string' && item.text) parts.push(item.text);
    } else if (type === 'input_image' || type === 'image' || type === 'image_url') {
      parts.push('[image]');
    } else if (typeof item.text === 'string' && item.text) {
      parts.push(item.text);
    }
  }
  return parts.join('\n').trim();
}

function extractReasoningText(payload: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(payload.summary)) {
    for (const entry of payload.summary) {
      const obj = object(entry);
      if (typeof obj.text === 'string' && obj.text.trim()) parts.push(obj.text.trim());
    }
  }
  if (Array.isArray(payload.content)) {
    for (const entry of payload.content) {
      const obj = object(entry);
      if (typeof obj.text === 'string' && obj.text.trim()) parts.push(obj.text.trim());
    }
  }
  if (typeof payload.text === 'string' && payload.text.trim()) {
    parts.push(payload.text.trim());
  }
  return parts.join('\n').trim();
}

function parseCodexTokenUsageObject(raw: Record<string, unknown>): CodexTokenUsage | null {
  const input = Math.max(0, Math.trunc(finiteNumber(raw.input_tokens)));
  const cachedInput = Math.max(0, Math.trunc(finiteNumber(raw.cached_input_tokens)));
  const cacheWrite = Math.max(0, Math.trunc(finiteNumber(raw.cache_write_input_tokens)));
  const output = Math.max(0, Math.trunc(finiteNumber(raw.output_tokens)));
  const reasoningOutput = Math.max(0, Math.trunc(finiteNumber(raw.reasoning_output_tokens)));
  const explicitTotal = Math.max(0, Math.trunc(finiteNumber(raw.total_tokens)));
  const total = explicitTotal > 0 ? explicitTotal : input + output;
  if (total === 0 && input === 0 && output === 0 && cachedInput === 0) return null;
  return { input, cachedInput, cacheWrite, output, reasoningOutput, total };
}

function stringifyToolOutput(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output === null || output === undefined) return '';
  if (Array.isArray(output)) {
    const text = extractResponsesContentText(output);
    if (text) return text;
  }
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

function parseResponseItemPayload(
  payload: Record<string, unknown>,
  timestamp: string | null,
  currentModel: string | null,
): CodexParsedEvent | null {
  const itemType = typeof payload.type === 'string' ? payload.type : '';
  if (itemType === 'message') {
    const role = typeof payload.role === 'string' ? payload.role.toLowerCase() : '';
    const text = extractResponsesContentText(payload.content);
    if (!text) return null;
    if (role === 'user') return { kind: 'user', timestamp, text };
    if (role === 'developer') return { kind: 'developer', timestamp, text };
    if (role === 'system') return { kind: 'system', timestamp, text };
    if (role === 'assistant') {
      return { kind: 'assistant', timestamp, text, model: currentModel };
    }
    return null;
  }

  if (itemType === 'reasoning') {
    const text = extractReasoningText(payload);
    if (!text) return null;
    return { kind: 'reasoning', timestamp, text, model: currentModel };
  }

  if (itemType === 'function_call') {
    const toolName = nonblankString(payload.name) ?? 'function_call';
    const callId = nonblankString(payload.call_id) ?? nonblankString(payload.id) ?? 'call';
    const toolArgs =
      typeof payload.arguments === 'string'
        ? payload.arguments
        : JSON.stringify(payload.arguments ?? {});
    return {
      kind: 'tool_call',
      timestamp,
      text: '',
      callId,
      toolName,
      toolArgs,
      model: currentModel,
    };
  }

  if (itemType === 'custom_tool_call') {
    const toolName = nonblankString(payload.name) ?? 'custom_tool';
    const callId = nonblankString(payload.call_id) ?? nonblankString(payload.id) ?? 'call';
    const input =
      typeof payload.input === 'string' ? payload.input : JSON.stringify(payload.input ?? {});
    return {
      kind: 'tool_call',
      timestamp,
      text: '',
      callId,
      toolName,
      toolArgs: JSON.stringify({ input }),
      model: currentModel,
    };
  }

  if (itemType === 'local_shell_call') {
    const callId = nonblankString(payload.call_id) ?? nonblankString(payload.id) ?? 'shell_call';
    const action = object(payload.action);
    return {
      kind: 'tool_call',
      timestamp,
      text: '',
      callId,
      toolName: 'local_shell',
      toolArgs: JSON.stringify(action),
      model: currentModel,
    };
  }

  if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
    const callId = nonblankString(payload.call_id) ?? nonblankString(payload.id) ?? 'call';
    return {
      kind: 'tool_result',
      timestamp,
      text: stringifyToolOutput(payload.output),
      callId,
    };
  }

  return null;
}

export function readCodexRolloutSession(
  filePath: string,
  fallbackSessionId: string,
  stateMeta?: CodexStateThreadMeta,
): CodexParsedSession | null {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(filePath);
  } catch {
    return null;
  }

  const warnings: string[] = [];
  let truncated = false;
  let content: string;
  if (st.size > MAX_CODEX_ROLLOUT_BYTES) {
    truncated = true;
    warnings.push(
      `Codex rollout file exceeds ${Math.round(MAX_CODEX_ROLLOUT_BYTES / (1024 * 1024))} MiB; truncated`,
    );
    const rawBuf = readFileSync(filePath).subarray(0, MAX_CODEX_ROLLOUT_BYTES);
    content = rawBuf.toString('utf8');
  } else {
    content = readFileSync(filePath, 'utf8');
  }

  let sessionId = stateMeta?.id ?? fallbackSessionId;
  let cwd: string | null = stateMeta?.cwd ?? null;
  let modelProvider: string | null = stateMeta?.modelProvider ?? null;
  let parentSession: string | null = stateMeta?.parentThreadId ?? null;
  let origin: string | null = parseOriginFromSource(stateMeta?.source, parentSession);
  let lastModel: string | null = null;
  let updatedAtMs = Math.max(st.mtimeMs, stateMeta?.updatedAtMs ?? 0);
  let lastUsage: CodexTokenUsage | null = null;
  let malformedLines = 0;

  const events: CodexParsedEvent[] = [];

  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let line: Record<string, unknown>;
    try {
      line = object(JSON.parse(trimmed));
    } catch {
      malformedLines++;
      continue;
    }

    const ts = nonblankString(line.timestamp);
    const tsMs = normalizeEpochMs(ts);
    if (tsMs > updatedAtMs) updatedAtMs = tsMs;

    const lineType = typeof line.type === 'string' ? line.type : '';
    const payload = object(line.payload);

    if (lineType === 'session_meta') {
      const metaId = nonblankString(payload.id);
      if (metaId) sessionId = metaId;
      cwd = nonblankString(payload.cwd) ?? cwd;
      modelProvider = nonblankString(payload.model_provider) ?? modelProvider;
      const sourceParent = extractParentFromSource(payload.source);
      if (sourceParent && !parentSession) parentSession = sourceParent;
      const sourceOrigin = parseOriginFromSource(payload.source, parentSession);
      if (sourceOrigin && !origin) origin = sourceOrigin;
      const baseInstructions = object(payload.base_instructions);
      const baseText = nonblankString(baseInstructions.text);
      if (baseText) {
        events.push({ kind: 'system', timestamp: ts, text: baseText });
      }
      continue;
    }

    if (lineType === 'turn_context') {
      cwd = nonblankString(payload.cwd) ?? cwd;
      lastModel = nonblankString(payload.model) ?? lastModel;
      continue;
    }

    if (lineType === 'response_item') {
      // Modern Codex wraps ResponseItemEnvelope as `{ item, metadata }` in some formats, or flat ResponseItem.
      const itemPayload =
        payload.item && typeof payload.item === 'object' && !Array.isArray(payload.item)
          ? object(payload.item)
          : payload;
      const parsed = parseResponseItemPayload(itemPayload, ts, lastModel);
      if (parsed) events.push(parsed);
      continue;
    }

    if (lineType === 'token_usage_record') {
      const info = object(payload.info);
      const usage =
        parseCodexTokenUsageObject(object(info.last_token_usage)) ??
        parseCodexTokenUsageObject(object(info.total_token_usage));
      if (usage) {
        lastUsage = usage;
        attachUsageToLastAssistantEvent(events, usage);
      }
      continue;
    }

    if (lineType === 'event_msg') {
      const msgType = typeof payload.type === 'string' ? payload.type : '';
      if (msgType === 'token_count') {
        const info = object(payload.info);
        const usage =
          parseCodexTokenUsageObject(object(info.last_token_usage)) ??
          parseCodexTokenUsageObject(object(info.total_token_usage));
        if (usage) {
          lastUsage = usage;
          attachUsageToLastAssistantEvent(events, usage);
        }
      }
      continue;
    }

    if (lineType === 'compacted') {
      const summary = nonblankString(payload.message);
      if (summary) {
        events.push({ kind: 'compaction', timestamp: ts, text: summary });
      }
    }
  }

  if (malformedLines > 0) {
    warnings.push(`Skipped ${malformedLines} malformed JSONL line(s) in Codex rollout`);
  }

  return {
    sessionId,
    cwd,
    sessionName: stateMeta?.name ?? stateMeta?.title ?? null,
    firstUserHint: stateMeta?.firstUserMessage ?? null,
    origin,
    parentSession,
    modelProvider,
    lastModel,
    updatedAtMs: updatedAtMs || Date.now(),
    events,
    lastUsage,
    totalTokensHint: stateMeta?.tokensUsed ?? null,
    truncated,
    warnings,
  };
}

function attachUsageToLastAssistantEvent(events: CodexParsedEvent[], usage: CodexTokenUsage): void {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev && (ev.kind === 'assistant' || ev.kind === 'tool_call')) {
      if (!ev.usage) ev.usage = usage;
      return;
    }
  }
}

function parseThreadHistoryItemJson(
  rawJson: string,
  timestamp: string | null,
): CodexParsedEvent | null {
  let item: Record<string, unknown>;
  try {
    item = object(JSON.parse(rawJson));
  } catch {
    return null;
  }
  const type = typeof item.type === 'string' ? item.type : '';
  const lower = type.toLowerCase();

  if (lower === 'usermessage' || lower === 'user_message') {
    const text = extractResponsesContentText(item.content) || nonblankString(item.text) || '';
    return text ? { kind: 'user', timestamp, text } : null;
  }
  if (lower === 'agentmessage' || lower === 'agent_message') {
    const text = extractResponsesContentText(item.content) || nonblankString(item.text) || '';
    return text ? { kind: 'assistant', timestamp, text } : null;
  }
  if (lower === 'reasoning') {
    const text = extractReasoningText(item);
    return text ? { kind: 'reasoning', timestamp, text } : null;
  }
  if (lower === 'commandexecution' || lower === 'command_execution') {
    const callId = nonblankString(item.id) ?? 'cmd';
    const cmd = nonblankString(item.command) ?? '';
    const output = nonblankString(item.aggregated_output) ?? nonblankString(item.output) ?? '';
    if (cmd && !output) {
      return {
        kind: 'tool_call',
        timestamp,
        text: '',
        callId,
        toolName: 'exec_command',
        toolArgs: JSON.stringify({ command: cmd }),
      };
    }
    return output
      ? { kind: 'tool_result', timestamp, text: output, callId }
      : cmd
        ? {
            kind: 'tool_call',
            timestamp,
            text: '',
            callId,
            toolName: 'exec_command',
            toolArgs: JSON.stringify({ command: cmd }),
          }
        : null;
  }

  return parseResponseItemPayload(item, timestamp, null);
}

export function readCodexSqliteSession(
  dbPath: string,
  threadId: string,
  stateMeta?: CodexStateThreadMeta,
): CodexParsedSession | null {
  let db: DatabaseSync | undefined;
  try {
    db = openSqliteReadOnly(dbPath);
    if (!hasTable(db, 'thread_items')) return null;
    const rows = db
      .prepare(
        `SELECT item_json, created_at_ms
         FROM thread_items
         WHERE thread_id = ?
         ORDER BY rollout_ordinal ASC, created_at_ms ASC`,
      )
      .all(threadId) as Array<Record<string, unknown>>;
    if (rows.length === 0) return null;

    const events: CodexParsedEvent[] = [];
    let updatedAtMs = stateMeta?.updatedAtMs ?? 0;
    for (const row of rows) {
      const tsMs = normalizeEpochMs(row.created_at_ms);
      if (tsMs > updatedAtMs) updatedAtMs = tsMs;
      const ts = tsMs > 0 ? new Date(tsMs).toISOString() : null;
      const itemJson = typeof row.item_json === 'string' ? row.item_json : '';
      if (!itemJson) continue;
      const parsed = parseThreadHistoryItemJson(itemJson, ts);
      if (parsed) events.push(parsed);
    }

    const parentSession = stateMeta?.parentThreadId ?? null;
    return {
      sessionId: threadId,
      cwd: stateMeta?.cwd ?? null,
      sessionName: stateMeta?.name ?? stateMeta?.title ?? null,
      firstUserHint: stateMeta?.firstUserMessage ?? null,
      origin: parseOriginFromSource(stateMeta?.source, parentSession),
      parentSession,
      modelProvider: stateMeta?.modelProvider ?? null,
      lastModel: null,
      updatedAtMs: updatedAtMs || Date.now(),
      events,
      lastUsage: null,
      totalTokensHint: stateMeta?.tokensUsed ?? null,
      truncated: false,
      warnings: [],
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function normalizeCodexUsage(usage: CodexTokenUsage | null): Record<string, unknown> | null {
  if (!usage) return null;
  const promptTokens = usage.input;
  const completionTokens = usage.output;
  const totalTokens = usage.total || promptTokens + completionTokens;
  if (totalTokens === 0 && usage.cachedInput === 0 && usage.cacheWrite === 0) return null;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    ...(usage.cachedInput > 0 || usage.cacheWrite > 0
      ? {
          prompt_tokens_details: {
            ...(usage.cachedInput > 0 ? { cached_tokens: usage.cachedInput } : {}),
            ...(usage.cacheWrite > 0 ? { cache_write_tokens: usage.cacheWrite } : {}),
          },
          ...(usage.cachedInput > 0 ? { cache_read_input_tokens: usage.cachedInput } : {}),
          ...(usage.cacheWrite > 0 ? { cache_creation_input_tokens: usage.cacheWrite } : {}),
        }
      : {}),
    ...(usage.reasoningOutput > 0
      ? { completion_tokens_details: { reasoning_tokens: usage.reasoningOutput } }
      : {}),
  };
}

function hashMessageUnit(msg: Record<string, unknown>): {
  value: Record<string, unknown>;
  hash: string;
} {
  return {
    value: msg,
    hash: createHash('sha256').update(JSON.stringify(msg)).digest('hex'),
  };
}

export function reconstructCodexSession(
  parsed: CodexParsedSession,
  sourceId: string,
): CodexReconstructedSession {
  const turns: CanonicalTurn[] = [];
  const contextUnits: Array<{ value: Record<string, unknown>; hash: string }> = [];
  const userMessagesForTitle = parsed.events
    .filter((ev) => ev.kind === 'user' && ev.text.trim())
    .map((ev) => ({ role: 'user', content: ev.text }));
  const firstUser =
    firstUserTitle(userMessagesForTitle) ??
    (parsed.firstUserHint
      ? firstUserTitle([{ role: 'user', content: parsed.firstUserHint }])
      : null);
  let lastModel = parsed.lastModel;
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let hasAnyUsage = false;

  let pendingReasoning: string[] = [];
  let pendingToolCalls: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }> = [];
  let pendingText: string[] = [];
  let pendingTimestamp: string | null = null;
  let pendingModel: string | null = null;
  let pendingUsage: CodexTokenUsage | null = null;

  const flushAssistantTurn = () => {
    if (
      pendingText.length === 0 &&
      pendingToolCalls.length === 0 &&
      pendingReasoning.length === 0
    ) {
      return;
    }
    const seq = turns.length + 1;
    const model = pendingModel ?? lastModel;
    if (pendingModel) lastModel = pendingModel;
    const provider = parsed.modelProvider ?? 'openai';
    const createdAt = pendingTimestamp ?? new Date(parsed.updatedAtMs || Date.now()).toISOString();
    const content = pendingText.join('\n\n').trim();
    const reasoning = pendingReasoning.join('\n\n').trim();
    const assistantMsg: Record<string, unknown> = {
      role: 'assistant',
      content: content || (pendingToolCalls.length > 0 ? '' : ''),
      ...(reasoning ? { reasoning_content: reasoning } : {}),
      ...(pendingToolCalls.length > 0 ? { tool_calls: pendingToolCalls } : {}),
    };
    const usage = normalizeCodexUsage(pendingUsage);
    if (pendingUsage) {
      hasAnyUsage = true;
      totalInput += pendingUsage.input;
      totalOutput += pendingUsage.output;
      totalCacheRead += pendingUsage.cachedInput;
      totalCacheWrite += pendingUsage.cacheWrite;
    }
    const unitHashes = {
      messages: contextUnits.map((u) => u.hash),
      tools: [] as string[],
    };
    const request: RequestBody = {
      ...(model ? { model } : {}),
      messages: contextUnits.map((u) => u.value),
    };
    const response = {
      messages: [assistantMsg],
      model,
      responseId: null,
      usage,
      complete: true,
      parseError: false,
      upstreamError: null,
    };
    const status = 'complete' as const;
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
    const stopReason = pendingToolCalls.length > 0 ? 'tool_calls' : 'stop';
    turns.push({
      id: `${sourceId}_turn_${seq}`,
      agent: 'codex',
      sourceId,
      sessionId: parsed.sessionId,
      seq,
      turn: seq,
      step: 1,
      createdAt,
      contentHash,
      unitHashes,
      request,
      response,
      status,
      summary: {
        source: 'codex-history',
        client: 'codex',
        codexHistory: { sourceId },
        responseId: null,
        responseModel: model,
        usage,
        provider,
        ...(model ? { model } : {}),
        ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
        ...(parsed.origin ? { origin: parsed.origin } : {}),
        ...(parsed.parentSession ? { parentSession: parsed.parentSession } : {}),
        stopReason,
      },
    });
    contextUnits.push(hashMessageUnit(assistantMsg));

    pendingReasoning = [];
    pendingToolCalls = [];
    pendingText = [];
    pendingTimestamp = null;
    pendingModel = null;
    pendingUsage = null;
  };

  for (const ev of parsed.events) {
    if (ev.kind === 'system' || ev.kind === 'developer') {
      flushAssistantTurn();
      contextUnits.push(hashMessageUnit({ role: 'system', content: ev.text }));
      continue;
    }
    if (ev.kind === 'user') {
      flushAssistantTurn();
      contextUnits.push(hashMessageUnit({ role: 'user', content: ev.text }));
      continue;
    }
    if (ev.kind === 'compaction') {
      flushAssistantTurn();
      contextUnits.push(
        hashMessageUnit({ role: 'system', content: `[Compacted context]\n${ev.text}` }),
      );
      continue;
    }
    if (ev.kind === 'tool_result') {
      flushAssistantTurn();
      contextUnits.push(
        hashMessageUnit({
          role: 'tool',
          tool_call_id: ev.callId ?? 'call',
          content: ev.text,
        }),
      );
      continue;
    }
    if (ev.kind === 'reasoning') {
      pendingReasoning.push(ev.text);
      pendingTimestamp = ev.timestamp ?? pendingTimestamp;
      pendingModel = ev.model ?? pendingModel;
      continue;
    }
    if (ev.kind === 'tool_call') {
      pendingToolCalls.push({
        id: ev.callId ?? `call_${pendingToolCalls.length + 1}`,
        type: 'function',
        function: {
          name: ev.toolName ?? 'tool',
          arguments: ev.toolArgs ?? '{}',
        },
      });
      pendingTimestamp = ev.timestamp ?? pendingTimestamp;
      pendingModel = ev.model ?? pendingModel;
      if (ev.usage) pendingUsage = ev.usage;
      continue;
    }
    if (ev.kind === 'assistant') {
      pendingText.push(ev.text);
      pendingTimestamp = ev.timestamp ?? pendingTimestamp;
      pendingModel = ev.model ?? pendingModel;
      if (ev.usage) pendingUsage = ev.usage;
    }
  }
  flushAssistantTurn();

  if (!hasAnyUsage && parsed.lastUsage) {
    hasAnyUsage = true;
    totalInput = parsed.lastUsage.input;
    totalOutput = parsed.lastUsage.output;
    totalCacheRead = parsed.lastUsage.cachedInput;
    totalCacheWrite = parsed.lastUsage.cacheWrite;
  }

  const totalTokens = hasAnyUsage
    ? totalInput + totalOutput
    : parsed.totalTokensHint && parsed.totalTokensHint > 0
      ? Math.trunc(parsed.totalTokensHint)
      : null;

  const sessionName = parsed.sessionName ?? firstUser;

  return {
    sessionId: parsed.sessionId,
    sessionName,
    firstUser,
    cwd: parsed.cwd,
    origin: parsed.origin,
    parentSession: parsed.parentSession,
    lastModel,
    lastProvider: parsed.modelProvider ?? 'openai',
    updatedAt: new Date(parsed.updatedAtMs || Date.now()).toISOString(),
    replies: turns.length,
    inputTokens: hasAnyUsage ? totalInput : null,
    outputTokens: hasAnyUsage ? totalOutput : null,
    cacheReadTokens: hasAnyUsage ? totalCacheRead : null,
    cacheWriteTokens: hasAnyUsage ? totalCacheWrite : null,
    totalTokens,
    turns,
    truncated: parsed.truncated,
    warnings: parsed.warnings,
  };
}
