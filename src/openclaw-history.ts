import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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
import { normalizeOpenClawUsage } from './server-openclaw-routes.ts';
import { firstUserTitle } from './session-title.ts';
import type { RequestBody } from './storage-types.ts';

export const OPENCLAW_AGENT_DB_FILENAME = 'openclaw-agent.sqlite';
export const OPENCLAW_INCOGNITO_DB_FILENAME = 'incognito-openclaw-agent.sqlite';
const OPENCLAW_SESSIONS_JSON = 'sessions.json';
const MAX_JSONL_BYTES = 64 * 1024 * 1024;

export type OpenClawBackend = 'jsonl' | 'sqlite';

export interface OpenClawSessionStoreMeta {
  agentId: string;
  sessionKey: string;
  sessionId: string;
  sessionFile: string | null;
  label: string | null;
  cwd: string | null;
  modelProvider: string | null;
  model: string | null;
  parentSession: string | null;
  isSubagent: boolean;
  incognito: boolean;
  updatedAtMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  totalTokens: number | null;
}

export interface OpenClawSessionArtifact {
  root: string;
  resolvedRoot: string;
  backend: OpenClawBackend;
  agentId: string;
  sessionKey: string | null;
  sessionId: string;
  path: string;
  dir: string;
  identity: string;
  size: number;
  mtimeMs: number;
}

export interface OpenClawTranscriptMessage {
  id: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: unknown;
  reasoning?: string | null;
  toolCalls?: Record<string, unknown>[];
  toolCallId?: string | null;
  toolName?: string | null;
  isError?: boolean;
  model?: string | null;
  provider?: string | null;
  usage?: Record<string, unknown> | null;
  error?: string | null;
  stopReason?: string | null;
  timestampMs: number;
}

export interface OpenClawParsedSession {
  agentId: string;
  sessionId: string;
  sessionKey: string | null;
  cwd: string | null;
  sessionName: string | null;
  parentSession: string | null;
  isSubagent: boolean;
  storeMeta: OpenClawSessionStoreMeta | null;
  messages: OpenClawTranscriptMessage[];
  truncated: boolean;
  warnings: string[];
}

export interface OpenClawReconstructedSession {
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
 * Resolve OpenClaw's state directory (`OPENCLAW_STATE_DIR` or `~/.openclaw`).
 */
export function getOpenClawStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.OPENCLAW_STATE_DIR?.trim();
  if (explicit) return expandHome(explicit);
  return join(homedir(), '.openclaw');
}

/**
 * Return all configured OpenClaw state roots: the default/env state dir plus any paths
 * specified via `LOOM_OPENCLAW_SESSION_DIRS`.
 */
export function configuredOpenClawRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (candidate: string) => {
    const resolved = resolve(candidate);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  };

  push(getOpenClawStateDir(env));

  for (const part of (env.LOOM_OPENCLAW_SESSION_DIRS ?? '').split(delimiter)) {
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

function optionalInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : null;
}

function parseTimestampMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function isIncognitoKey(sessionKey: string | null | undefined): boolean {
  if (!sessionKey) return false;
  const lower = sessionKey.toLowerCase();
  return lower.includes(':incognito:') || lower.endsWith(':incognito');
}

/**
 * Read `<stateRoot>/agents/<agentId>/sessions/sessions.json` and index entries by `sessionId`.
 */
export function readOpenClawSessionsMetaMap(
  stateRoot: string,
  agentId: string,
): Map<string, OpenClawSessionStoreMeta> {
  const map = new Map<string, OpenClawSessionStoreMeta>();
  const storePath = join(stateRoot, 'agents', agentId, 'sessions', OPENCLAW_SESSIONS_JSON);
  if (!existsSync(storePath)) return map;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(storePath, 'utf8'));
  } catch {
    return map;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return map;

  for (const [sessionKey, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    const sessionId = nonblankString(entry.sessionId);
    if (!sessionId) continue;

    const worktree = object(entry.worktree);
    const parentSession =
      nonblankString(entry.parentSessionId) ??
      nonblankString(entry.spawnedBySessionId) ??
      nonblankString(entry.parentSessionKey) ??
      nonblankString(entry.spawnedBy);
    const isSubagent = Boolean(
      parentSession ||
        entry.subagentRole ||
        (typeof entry.spawnDepth === 'number' && entry.spawnDepth > 0),
    );
    const incognito = entry.incognito === true || isIncognitoKey(sessionKey);
    const label =
      nonblankString(entry.label) ??
      nonblankString(entry.autoLabel) ??
      nonblankString(entry.displayName);
    const cwd =
      nonblankString(worktree.canonicalWorkspaceDir) ??
      nonblankString(entry.spawnedWorkspaceDir) ??
      nonblankString(entry.spawnedCwd) ??
      nonblankString(entry.execCwd);

    map.set(sessionId, {
      agentId,
      sessionKey,
      sessionId,
      sessionFile: nonblankString(entry.sessionFile),
      label,
      cwd,
      modelProvider: nonblankString(entry.modelProvider) ?? nonblankString(entry.providerOverride),
      model: nonblankString(entry.model) ?? nonblankString(entry.modelOverride),
      parentSession,
      isSubagent,
      incognito,
      updatedAtMs: parseTimestampMs(entry.updatedAt ?? entry.lastActivityAt ?? entry.createdAt),
      inputTokens: optionalInt(entry.inputTokens),
      outputTokens: optionalInt(entry.outputTokens),
      cacheRead: optionalInt(entry.cacheRead),
      cacheWrite: optionalInt(entry.cacheWrite),
      totalTokens: optionalInt(entry.totalTokens),
    });
  }
  return map;
}

/**
 * Look up a session's `(agentId, sessionKey)` across all agents under an OpenClaw state root.
 */
export function lookupOpenClawSessionStoreMeta(
  stateRoot: string,
  sessionId: string,
  preferredAgentId?: string,
): OpenClawSessionStoreMeta | null {
  if (preferredAgentId) {
    const direct = readOpenClawSessionsMetaMap(stateRoot, preferredAgentId).get(sessionId);
    if (direct) return direct;
  }
  const agentsDir = join(stateRoot, 'agents');
  if (!existsSync(agentsDir)) return null;
  let entries: string[];
  try {
    entries = readdirSync(agentsDir);
  } catch {
    return null;
  }
  for (const agentId of entries) {
    const found = readOpenClawSessionsMetaMap(stateRoot, agentId).get(sessionId);
    if (found) return found;
  }
  return null;
}

function openSqliteReadOnly(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 1000');
  } catch {
    // Ignore pragma failures on strict read-only connections.
  }
  return db;
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  );
}

/**
 * Discover OpenClaw session artifacts across configured state roots.
 * Supports both per-agent SQLite (`agents/<agentId>/agent/openclaw-agent.sqlite`) and
 * per-session JSONL transcripts (`agents/<agentId>/sessions/<sessionId>.jsonl`),
 * deduplicating by `(agentId, sessionId)` and skipping incognito sessions.
 */
export async function discoverOpenClawSessionArtifacts(
  roots: readonly string[],
  options?: AgentDiscoverOptions,
): Promise<{
  artifacts: OpenClawSessionArtifact[];
  missingRoots: string[];
  partialRoots?: string[];
}> {
  const strict = options?.strict === true;
  const artifacts: OpenClawSessionArtifact[] = [];
  const missingRoots: string[] = [];
  const partialRootSet = new Set<string>();
  const seenKeys = new Set<string>();
  const markPartial = (root: string, resolvedRoot?: string) => {
    partialRootSet.add(root);
    if (resolvedRoot) partialRootSet.add(resolvedRoot);
  };

  for (const root of roots) {
    let rootError = false;
    const resolvedRoot = await realpath(root).catch((error) => {
      if (isMissingPathError(error)) return undefined;
      if (strict) throw error;
      rootError = true;
      markPartial(root);
      return undefined;
    });
    if (rootError) continue;
    if (!resolvedRoot) {
      missingRoots.push(root);
      continue;
    }
    const agentsDir = join(resolvedRoot, 'agents');
    if (!existsSync(agentsDir)) continue;

    let agentDirs: string[];
    try {
      agentDirs = readdirSync(agentsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name)
        .sort();
    } catch (error) {
      if (isMissingPathError(error)) continue;
      if (strict) throw error;
      markPartial(root, resolvedRoot);
      continue;
    }

    for (const agentId of agentDirs) {
      const metaMap = readOpenClawSessionsMetaMap(resolvedRoot, agentId);
      const discoveredForAgent = new Set<string>();

      // 1. Newer per-agent SQLite store (never touch incognito-openclaw-agent.sqlite).
      const sqlitePath = join(resolvedRoot, 'agents', agentId, 'agent', OPENCLAW_AGENT_DB_FILENAME);
      if (existsSync(sqlitePath)) {
        const realDb = await realpath(sqlitePath).catch((error) => {
          if (isMissingPathError(error)) return undefined;
          if (strict) throw error;
          markPartial(root, resolvedRoot);
          return undefined;
        });
        const st = realDb
          ? await lstat(realDb).catch((error) => {
              if (isMissingPathError(error)) return undefined;
              if (strict) throw error;
              markPartial(root, resolvedRoot);
              return undefined;
            })
          : undefined;
        if (
          realDb &&
          st?.isFile() &&
          isInsideRoot(resolvedRoot, realDb) &&
          basename(realDb) !== OPENCLAW_INCOGNITO_DB_FILENAME
        ) {
          let db: DatabaseSync | undefined;
          try {
            db = openSqliteReadOnly(realDb);
            if (hasTable(db, 'transcript_events')) {
              const rows = db
                .prepare(
                  `SELECT session_id, COUNT(*) AS cnt, MAX(seq) AS max_seq, MAX(created_at) AS max_ts
                   FROM transcript_events
                   GROUP BY session_id`,
                )
                .all() as Array<{
                session_id?: unknown;
                cnt?: unknown;
                max_seq?: unknown;
                max_ts?: unknown;
              }>;
              for (const row of rows) {
                const sessionId = nonblankString(row.session_id);
                if (!sessionId) continue;
                const meta = metaMap.get(sessionId);
                if (meta?.incognito) continue;
                const dedupeKey = `${resolvedRoot}\0${agentId}\0${sessionId}`;
                if (seenKeys.has(dedupeKey)) continue;
                seenKeys.add(dedupeKey);
                discoveredForAgent.add(sessionId);

                const cnt = typeof row.cnt === 'number' ? Math.max(0, Math.trunc(row.cnt)) : 0;
                const maxSeq =
                  typeof row.max_seq === 'number' ? Math.max(0, Math.trunc(row.max_seq)) : 0;
                const maxTs = parseTimestampMs(row.max_ts);
                const mtimeMs = Math.max(meta?.updatedAtMs ?? 0, maxTs);
                artifacts.push({
                  root,
                  resolvedRoot,
                  backend: 'sqlite',
                  agentId,
                  sessionKey: meta?.sessionKey ?? null,
                  sessionId,
                  path: realDb,
                  dir: dirname(realDb),
                  identity: `sqlite:${agentId}:${sessionId}:${cnt}:${maxSeq}:${mtimeMs}`,
                  size: cnt + maxSeq + Math.max(0, meta?.totalTokens ?? 0),
                  mtimeMs,
                });
              }
            }
          } catch (error) {
            if (!isMissingPathError(error)) {
              if (strict) throw error;
              markPartial(root, resolvedRoot);
            }
          } finally {
            db?.close();
          }
        }
      }

      // 2. JSONL transcripts under agents/<agentId>/sessions/*.jsonl.
      const sessionsDir = join(resolvedRoot, 'agents', agentId, 'sessions');
      if (!existsSync(sessionsDir)) continue;
      let files: string[];
      try {
        files = readdirSync(sessionsDir)
          .filter((name) => name.endsWith('.jsonl') && !name.startsWith('.'))
          .sort();
      } catch (error) {
        if (isMissingPathError(error)) continue;
        if (strict) throw error;
        markPartial(root, resolvedRoot);
        continue;
      }

      for (const fileName of files) {
        const candidate = join(sessionsDir, fileName);
        const realFile = await realpath(candidate).catch((error) => {
          if (isMissingPathError(error)) return undefined;
          if (strict) throw error;
          markPartial(root, resolvedRoot);
          return undefined;
        });
        if (!realFile || !isInsideRoot(resolvedRoot, realFile)) continue;
        const st = await lstat(realFile).catch((error) => {
          if (isMissingPathError(error)) return undefined;
          if (strict) throw error;
          markPartial(root, resolvedRoot);
          return undefined;
        });
        if (!st?.isFile()) continue;

        const sessionId = fileName.slice(0, -'.jsonl'.length);
        if (!sessionId || discoveredForAgent.has(sessionId)) continue;
        const meta = metaMap.get(sessionId);
        if (meta?.incognito) continue;

        const dedupeKey = `${resolvedRoot}\0${agentId}\0${sessionId}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);

        artifacts.push({
          root,
          resolvedRoot,
          backend: 'jsonl',
          agentId,
          sessionKey: meta?.sessionKey ?? null,
          sessionId,
          path: realFile,
          dir: dirname(realFile),
          identity: `${st.dev}:${st.ino}`,
          size: st.size,
          mtimeMs: Math.max(meta?.updatedAtMs ?? 0, Math.trunc(st.mtimeMs)),
        });
      }
    }
  }

  return {
    artifacts,
    missingRoots,
    ...(partialRootSet.size > 0 ? { partialRoots: [...partialRootSet] } : {}),
  };
}

function normalizeTranscriptMessageRecord(
  entry: Record<string, unknown>,
  fallbackId: string,
): OpenClawTranscriptMessage | null {
  const outerType = nonblankString(entry.type);
  const rawMessage =
    outerType === 'message' && entry.message && typeof entry.message === 'object'
      ? (entry.message as Record<string, unknown>)
      : typeof entry.role === 'string'
        ? entry
        : null;
  if (!rawMessage) return null;

  const rawRole = nonblankString(rawMessage.role)?.toLowerCase();
  if (!rawRole) return null;

  const id = nonblankString(entry.id) ?? nonblankString(rawMessage.id) ?? fallbackId;
  const timestampMs =
    parseTimestampMs(rawMessage.timestamp) || parseTimestampMs(entry.timestamp) || 0;

  if (rawRole === 'toolresult' || rawRole === 'tool_result' || rawRole === 'tool') {
    const content = extractPlainContent(rawMessage.content);
    return {
      id,
      role: 'tool',
      content,
      toolCallId:
        nonblankString(rawMessage.toolCallId) ??
        nonblankString(rawMessage.tool_call_id) ??
        nonblankString(rawMessage.callId),
      toolName: nonblankString(rawMessage.toolName) ?? nonblankString(rawMessage.name),
      isError: rawMessage.isError === true,
      timestampMs,
    };
  }

  if (rawRole === 'system' || rawRole === 'developer') {
    return {
      id,
      role: 'system',
      content: extractPlainContent(rawMessage.content),
      timestampMs,
    };
  }

  if (rawRole === 'user') {
    return {
      id,
      role: 'user',
      content: normalizeUserContent(rawMessage.content),
      timestampMs,
    };
  }

  if (rawRole === 'assistant') {
    const { content, reasoning, toolCalls } = extractAssistantContent(rawMessage);
    const usage = normalizeOpenClawUsage(rawMessage.usage);
    const error = nonblankString(rawMessage.errorMessage) ?? nonblankString(rawMessage.error);
    return {
      id,
      role: 'assistant',
      content,
      reasoning,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      model: nonblankString(rawMessage.model),
      provider: nonblankString(rawMessage.provider),
      usage,
      error,
      stopReason: nonblankString(rawMessage.stopReason),
      timestampMs,
    };
  }

  return null;
}

function extractPlainContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      if (item) parts.push(item);
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const block = item as Record<string, unknown>;
    const type = nonblankString(block.type);
    if (
      (type === 'text' || type === 'input_text' || type === 'output_text') &&
      typeof block.text === 'string'
    ) {
      parts.push(block.text);
    } else if (type === 'image') {
      parts.push('[image]');
    }
  }
  return parts.join('\n');
}

function normalizeUserContent(content: unknown): unknown {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return extractPlainContent(content);
  const hasNonText = content.some((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const type = nonblankString((item as Record<string, unknown>).type);
    return type !== 'text' && type !== 'input_text';
  });
  if (!hasNonText) return extractPlainContent(content);
  return content;
}

function extractAssistantContent(rawMessage: Record<string, unknown>): {
  content: string;
  reasoning: string | null;
  toolCalls: Record<string, unknown>[];
} {
  const rawContent = rawMessage.content;
  const existingToolCalls = Array.isArray(rawMessage.tool_calls)
    ? rawMessage.tool_calls.filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === 'object' && !Array.isArray(item)),
      )
    : [];
  const existingReasoning =
    nonblankString(rawMessage.reasoning_content) ?? nonblankString(rawMessage.reasoning);

  if (typeof rawContent === 'string') {
    return {
      content: rawContent,
      reasoning: existingReasoning,
      toolCalls: existingToolCalls,
    };
  }
  if (!Array.isArray(rawContent)) {
    return {
      content: '',
      reasoning: existingReasoning,
      toolCalls: existingToolCalls,
    };
  }

  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const toolCalls: Record<string, unknown>[] = [...existingToolCalls];

  for (const item of rawContent) {
    if (typeof item === 'string') {
      if (item) textParts.push(item);
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const block = item as Record<string, unknown>;
    const type = nonblankString(block.type);
    if ((type === 'text' || type === 'output_text') && typeof block.text === 'string') {
      if (block.text) textParts.push(block.text);
    } else if (type === 'thinking') {
      const thought =
        typeof block.thinking === 'string'
          ? block.thinking
          : typeof block.text === 'string'
            ? block.text
            : '';
      if (thought) thinkingParts.push(thought);
    } else if (type === 'toolCall' || type === 'tool_use') {
      const name = typeof block.name === 'string' ? block.name : '';
      const callId = nonblankString(block.id) ?? `call_${toolCalls.length + 1}`;
      const args = block.arguments ?? block.input ?? {};
      toolCalls.push({
        id: callId,
        type: 'function',
        function: {
          name,
          arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
        },
      });
    }
  }

  return {
    content: textParts.join('\n'),
    reasoning: thinkingParts.length > 0 ? thinkingParts.join('\n\n') : existingReasoning,
    toolCalls,
  };
}

function parseTranscriptEvents(
  rawEvents: Record<string, unknown>[],
  agentId: string,
  sessionId: string,
  storeMeta: OpenClawSessionStoreMeta | null,
): OpenClawParsedSession {
  const messages: OpenClawTranscriptMessage[] = [];
  const warnings: string[] = [];
  let headerCwd: string | null = null;
  let sessionName = storeMeta?.label ?? null;

  for (let i = 0; i < rawEvents.length; i++) {
    const entry = rawEvents[i];
    if (!entry) continue;
    const type = nonblankString(entry.type);
    if (type === 'session') {
      if (!headerCwd) headerCwd = nonblankString(entry.cwd);
      continue;
    }
    if (type === 'session_info') {
      const name = nonblankString(entry.name) ?? nonblankString(entry.title);
      if (name) sessionName = name;
      continue;
    }
    if (type === 'compaction') {
      const summary = nonblankString(entry.summary);
      if (summary) {
        messages.push({
          id: nonblankString(entry.id) ?? `compaction-${i}`,
          role: 'system',
          content: `[Compaction summary]\n${summary}`,
          timestampMs: parseTimestampMs(entry.timestamp),
        });
      }
      continue;
    }
    const normalized = normalizeTranscriptMessageRecord(entry, `evt-${i}`);
    if (normalized) messages.push(normalized);
  }

  return {
    agentId,
    sessionId,
    sessionKey: storeMeta?.sessionKey ?? null,
    cwd: storeMeta?.cwd ?? headerCwd,
    sessionName,
    parentSession: storeMeta?.parentSession ?? null,
    isSubagent: storeMeta?.isSubagent ?? false,
    storeMeta,
    messages,
    truncated: false,
    warnings,
  };
}

export function readOpenClawJsonlSession(
  filePath: string,
  agentId: string,
  sessionId: string,
  storeMeta: OpenClawSessionStoreMeta | null,
): OpenClawParsedSession | null {
  let content: string;
  let truncated = false;
  try {
    const buf = readFileSync(filePath);
    if (buf.byteLength > MAX_JSONL_BYTES) {
      content = buf.subarray(0, MAX_JSONL_BYTES).toString('utf8');
      truncated = true;
    } else {
      content = buf.toString('utf8');
    }
  } catch {
    return null;
  }

  const events: Record<string, unknown>[] = [];
  const warnings: string[] = [];
  const lines = content.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        events.push(parsed as Record<string, unknown>);
      }
    } catch {
      if (!(truncated && i === lines.length - 1)) {
        warnings.push(`Skipped malformed JSONL line ${i + 1}`);
      }
    }
  }

  const session = parseTranscriptEvents(events, agentId, sessionId, storeMeta);
  session.truncated = truncated;
  session.warnings.push(...warnings);
  return session;
}

export function readOpenClawSqliteSession(
  dbPath: string,
  agentId: string,
  sessionId: string,
  storeMeta: OpenClawSessionStoreMeta | null,
): OpenClawParsedSession | null {
  let db: DatabaseSync | undefined;
  try {
    db = openSqliteReadOnly(dbPath);
    if (!hasTable(db, 'transcript_events')) return null;
    const rows = db
      .prepare(
        `SELECT seq, event_json, created_at
         FROM transcript_events
         WHERE session_id = ?
         ORDER BY seq ASC`,
      )
      .all(sessionId) as Array<{ seq?: unknown; event_json?: unknown; created_at?: unknown }>;
    if (rows.length === 0) return null;

    const events: Record<string, unknown>[] = [];
    const warnings: string[] = [];
    for (const row of rows) {
      if (typeof row.event_json !== 'string') continue;
      try {
        const parsed: unknown = JSON.parse(row.event_json);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          if (obj.timestamp === undefined && row.created_at !== undefined) {
            obj.timestamp = row.created_at;
          }
          events.push(obj);
        }
      } catch {
        warnings.push(`Skipped malformed transcript_events row seq=${String(row.seq ?? '?')}`);
      }
    }
    const session = parseTranscriptEvents(events, agentId, sessionId, storeMeta);
    session.warnings.push(...warnings);
    return session;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function toCanonicalWireMessage(msg: OpenClawTranscriptMessage): Record<string, unknown> {
  if (msg.role === 'tool') {
    return {
      role: 'tool',
      content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? ''),
      ...(msg.toolCallId ? { tool_call_id: msg.toolCallId } : {}),
      ...(msg.toolName ? { name: msg.toolName } : {}),
    };
  }
  if (msg.role === 'assistant') {
    return {
      role: 'assistant',
      content: typeof msg.content === 'string' ? msg.content : '',
      ...(msg.reasoning ? { reasoning_content: msg.reasoning } : {}),
      ...(msg.toolCalls && msg.toolCalls.length > 0 ? { tool_calls: msg.toolCalls } : {}),
    };
  }
  return {
    role: msg.role,
    content: msg.content,
  };
}

function hashValue(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function openclawTurnId(sourceId: string, seq: number, messageId: string): string {
  const hex = createHash('sha256')
    .update(`openclaw-history-turn:v1:${sourceId}:${seq}:${messageId}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function reconstructOpenClawSession(
  parsed: OpenClawParsedSession,
  sourceId: string,
): OpenClawReconstructedSession {
  const turns: CanonicalTurn[] = [];
  const historyWireMessages: Record<string, unknown>[] = [];
  let firstUser: string | null = null;
  let lastModel = parsed.storeMeta?.model ?? null;
  let lastProvider = parsed.storeMeta?.modelProvider ?? null;
  let latestTimestampMs = parsed.storeMeta?.updatedAtMs ?? 0;

  let sumInput = 0;
  let sumOutput = 0;
  let sumCacheRead = 0;
  let sumCacheWrite = 0;
  let sumTotal = 0;
  let hasTurnUsage = false;
  let userTurnCounter = 0;
  let stepInTurn = 0;

  for (const msg of parsed.messages) {
    if (msg.timestampMs > latestTimestampMs) latestTimestampMs = msg.timestampMs;

    if (msg.role === 'user') {
      userTurnCounter++;
      stepInTurn = 0;
      if (firstUser === null) {
        const text = extractPlainContent(msg.content);
        const title = firstUserTitle(text);
        if (title) firstUser = title;
      }
      historyWireMessages.push(toCanonicalWireMessage(msg));
      continue;
    }

    if (msg.role !== 'assistant') {
      historyWireMessages.push(toCanonicalWireMessage(msg));
      continue;
    }

    stepInTurn++;
    const seq = turns.length + 1;
    const model = msg.model ?? lastModel;
    const provider = msg.provider ?? lastProvider;
    if (model) lastModel = model;
    if (provider) lastProvider = provider;

    const requestMessages = historyWireMessages.map((m) => ({ ...m }));
    const request: RequestBody = {
      ...(model ? { model } : {}),
      messages: requestMessages,
    };
    const responseMessage = toCanonicalWireMessage(msg);
    const createdAt = new Date(msg.timestampMs || latestTimestampMs || Date.now()).toISOString();
    const status: 'complete' | 'error' | 'interrupted' = msg.error
      ? 'error'
      : msg.stopReason === 'aborted'
        ? 'interrupted'
        : 'complete';

    const usage = msg.usage ?? null;
    if (usage) {
      hasTurnUsage = true;
      const p = optionalInt(usage.prompt_tokens) ?? 0;
      const c = optionalInt(usage.completion_tokens) ?? 0;
      const t = optionalInt(usage.total_tokens) ?? p + c;
      const cr = optionalInt(usage.cached_tokens) ?? 0;
      const cw = optionalInt(usage.cache_write_tokens) ?? 0;
      sumInput += p;
      sumOutput += c;
      sumCacheRead += cr;
      sumCacheWrite += cw;
      sumTotal += t;
    }

    const messageHashes = requestMessages.map((m) => hashValue(m));
    const contentHash = hashValue({ request, response: responseMessage });

    turns.push({
      id: openclawTurnId(sourceId, seq, msg.id),
      agent: 'openclaw',
      sourceId,
      sessionId: parsed.sessionId,
      seq,
      turn: userTurnCounter > 0 ? userTurnCounter : seq,
      step: stepInTurn,
      createdAt,
      contentHash,
      unitHashes: { messages: messageHashes, tools: [] },
      request,
      response: {
        messages: [responseMessage],
        model: model ?? null,
        responseId: null,
        usage,
        complete: status === 'complete',
        parseError: false,
        upstreamError: msg.error ?? null,
      },
      status,
      summary: {
        source: 'openclaw-history',
        client: 'openclaw',
        openclawHistory: { sourceId },
        responseId: null,
        responseModel: model ?? null,
        usage,
        ...(provider ? { provider } : {}),
        ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
        ...(parsed.sessionName ? { sessionName: parsed.sessionName } : {}),
        ...(parsed.sessionKey ? { openclawSessionKey: parsed.sessionKey } : {}),
        openclawAgentId: parsed.agentId,
        ...(parsed.parentSession
          ? { parentSession: parsed.parentSession, origin: 'subagent' }
          : {}),
      },
    });

    historyWireMessages.push(responseMessage);
  }

  const meta = parsed.storeMeta;
  const inputTokens = hasTurnUsage
    ? sumInput
    : meta && meta.inputTokens !== null
      ? meta.inputTokens + (meta.cacheRead ?? 0) + (meta.cacheWrite ?? 0)
      : null;
  const outputTokens = hasTurnUsage ? sumOutput : (meta?.outputTokens ?? null);
  const cacheReadTokens = hasTurnUsage ? sumCacheRead : (meta?.cacheRead ?? null);
  const cacheWriteTokens = hasTurnUsage ? sumCacheWrite : (meta?.cacheWrite ?? null);
  const totalTokens = hasTurnUsage
    ? sumTotal
    : (meta?.totalTokens ??
      (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null));

  return {
    sessionId: parsed.sessionId,
    sessionName: parsed.sessionName,
    firstUser,
    cwd: parsed.cwd,
    origin: parsed.isSubagent ? 'subagent' : null,
    parentSession: parsed.parentSession,
    lastModel,
    lastProvider,
    updatedAt: new Date(latestTimestampMs || Date.now()).toISOString(),
    replies: turns.length,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    turns,
    truncated: parsed.truncated,
    warnings: parsed.warnings,
  };
}
