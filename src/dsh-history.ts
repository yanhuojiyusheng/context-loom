import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdDecompressSync } from 'node:zlib';
import { type AgentDiscoverOptions, isMissingPathError } from './agent-history.ts';
import { getDshHomeDir } from './agent-integrations.ts';
import { dedupeReasoningAliases, object } from './protocol.ts';
import { firstUserTitle } from './session-title.ts';
import type { RequestBody } from './storage-types.ts';

export const DSH_DELETION_RESIDUE_INFIX = '~deleting-';
export const DSH_LEASE_FILENAME = 'session.lock';
export const DEFAULT_DSH_MAX_FILE_BYTES = 128 * 1024 * 1024;

export type DshSessionBackend = 'jsonl' | 'sqlite';

export interface DshSessionArtifact {
  backend: DshSessionBackend;
  root: string;
  resolvedRoot: string;
  path: string;
  dir: string;
  sessionId?: string;
  compression?: 'zstd' | 'none';
  version?: number;
  identity: string;
  size: number;
  mtimeMs: number;
}

export interface DshHeader {
  version: number;
  id: string;
  createdAt: number;
  cwd?: string;
  parentSession?: string;
  isSeeded?: boolean;
  origin?: string;
  delegationDepth?: number;
  agentPreset?: string;
  raw: Record<string, unknown>;
}

export type DshSurfaceOp = 'append' | { op: 'replace'; startSeq: number; endSeq: number };

export interface DshSessionEvent {
  seq: number;
  type: string;
  time: number;
  data: unknown;
  surfaceOp?: DshSurfaceOp;
}

export interface DshParsedSession {
  header: DshHeader;
  events: DshSessionEvent[];
  truncated: boolean;
  warnings: string[];
}

export interface DshRequestImport {
  id: string;
  sourceId: string;
  sessionId: string;
  seq: number;
  turn: number | null;
  step: number | null;
  createdAt: string;
  contentHash: string;
  unitHashes: { messages: string[]; tools: string[] };
  request: RequestBody;
  response: {
    messages: Record<string, unknown>[];
    model: string | null;
    responseId: string | null;
    usage: Record<string, unknown> | null;
    complete: boolean;
    parseError: boolean;
    upstreamError: string | null;
  };
  status: 'complete' | 'error' | 'interrupted';
  summary: {
    source: 'dsh-history';
    client: 'dsh';
    responseId: string | null;
    responseModel: string | null;
    usage: Record<string, unknown> | null;
    [key: string]: unknown;
  };
}

export interface DshReconstructedSession {
  sessionId: string;
  header: DshHeader;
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
  turns: DshRequestImport[];
  truncated: boolean;
  warnings: string[];
}

export interface ZstdFrameRange {
  start: number;
  end: number;
}

export interface ZstdFrameScan {
  frames: ZstdFrameRange[];
  tornStart?: number;
}

const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_SKIPPABLE_MIN = 0x184d2a50;
const ZSTD_SKIPPABLE_MAX = 0x184d2a5f;
const GENERATION_LOG_RE = /^session(?:\.v([1-9]\d*))?\.jsonl(\.zstd)?$/;
const SURFACE_EVENT_TYPES = new Set<string>([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
]);
const SAFE_OPEN_FLAGS = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function expandHome(raw: string): string {
  return resolve(raw.replace(/^~(?=$|[\\/])/u, homedir()));
}

/** Return configured DSH session roots: `$DSH_HOME/sessions` plus `LOOM_DSH_SESSION_DIRS`. */
export function configuredDshRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (candidate: string) => {
    const resolved = resolve(candidate);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  };
  push(join(getDshHomeDir(env), 'sessions'));
  for (const part of (env.LOOM_DSH_SESSION_DIRS ?? '').split(delimiter)) {
    const trimmed = part.trim();
    if (trimmed) push(expandHome(trimmed));
  }
  return out;
}

export function isDshDeletionResidue(name: string): boolean {
  return name.includes(DSH_DELETION_RESIDUE_INFIX);
}

/**
 * Parse a canonical DSH JSONL generation filename (`session.jsonl`, `session.v4.jsonl.zstd`, etc.).
 * Returns null for temporary, noncanonical, or unrelated filenames.
 */
export function parseDshLogFilename(
  filename: string,
): { version: number; compression: 'zstd' | 'none' } | null {
  const match = GENERATION_LOG_RE.exec(filename);
  if (!match) return null;
  const version = match[1] ? Number(match[1]) : 0;
  if (!Number.isSafeInteger(version) || version < 0) return null;
  return {
    version,
    compression: match[2] === '.zstd' ? 'zstd' : 'none',
  };
}

/**
 * Scan concatenated RFC 8878 Zstandard frames without decompressing payloads.
 * Throws on invalid magic/header/block structure; returns `tornStart` when EOF truncates
 * the trailing frame.
 */
export function scanZstdFrames(
  buffer: Buffer,
  maxFrames = Number.POSITIVE_INFINITY,
): ZstdFrameScan {
  const frames: ZstdFrameRange[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    const magic = buffer.readUInt32LE(offset);

    if (magic >= ZSTD_SKIPPABLE_MIN && magic <= ZSTD_SKIPPABLE_MAX) {
      if (buffer.length - offset < 8) return { frames, tornStart: start };
      const skippableSize = buffer.readUInt32LE(offset + 4);
      const next = offset + 8 + skippableSize;
      if (next > buffer.length) return { frames, tornStart: start };
      offset = next;
      continue;
    }

    if (magic !== ZSTD_MAGIC) {
      throw new Error(`Corrupt Zstandard session log: invalid frame magic at byte ${offset}`);
    }
    offset += 4;

    if (offset >= buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) {
      throw new Error(
        `Corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`,
      );
    }

    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) {
        throw new Error(`Corrupt Zstandard session log: reserved block type at byte ${offset - 3}`);
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }

    frames.push({ start, end: offset });
    if (frames.length >= maxFrames) return { frames };
  }

  return { frames };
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

function fileIdentity(info: { dev: number; ino: number }): string {
  return `${info.dev}:${info.ino}`;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value);
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

function normalizeHeader(raw: Record<string, unknown>): DshHeader {
  if (raw.type !== 'session' || typeof raw.id !== 'string' || !raw.id.trim()) {
    throw new Error('Invalid DSH session header: missing type="session" or id');
  }
  const version =
    typeof raw.version === 'number' && Number.isSafeInteger(raw.version) && raw.version >= 0
      ? raw.version
      : 0;
  const createdAt = parseTimestampMs(raw.createdAt ?? raw.timestamp) ?? 0;
  return {
    version,
    id: raw.id,
    createdAt,
    ...(typeof raw.cwd === 'string' && raw.cwd.trim() ? { cwd: raw.cwd.trim() } : {}),
    ...(typeof raw.parentSession === 'string' && raw.parentSession.trim()
      ? { parentSession: raw.parentSession.trim() }
      : {}),
    ...(typeof raw.isSeeded === 'boolean' ? { isSeeded: raw.isSeeded } : {}),
    ...(typeof raw.origin === 'string' && raw.origin.trim() ? { origin: raw.origin.trim() } : {}),
    ...(typeof raw.delegationDepth === 'number' && Number.isSafeInteger(raw.delegationDepth)
      ? { delegationDepth: raw.delegationDepth }
      : {}),
    ...(typeof raw.agentPreset === 'string' && raw.agentPreset.trim()
      ? { agentPreset: raw.agentPreset.trim() }
      : {}),
    raw,
  };
}

function parseSurfaceOp(raw: unknown): DshSurfaceOp | undefined {
  if (raw === 'append') return 'append';
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      return parseSurfaceOp(JSON.parse(raw));
    } catch {
      return undefined;
    }
  }
  const obj = object(raw);
  if (
    obj.op === 'replace' &&
    typeof obj.startSeq === 'number' &&
    Number.isSafeInteger(obj.startSeq) &&
    obj.startSeq >= 0 &&
    typeof obj.endSeq === 'number' &&
    Number.isSafeInteger(obj.endSeq) &&
    obj.endSeq >= 0
  ) {
    return { op: 'replace', startSeq: obj.startSeq, endSeq: obj.endSeq };
  }
  return undefined;
}

function normalizeEvent(raw: Record<string, unknown>, fallbackSeq: number): DshSessionEvent | null {
  if (typeof raw.type !== 'string' || !raw.type) return null;
  const seq =
    typeof raw.seq === 'number' && Number.isSafeInteger(raw.seq) && raw.seq >= 0
      ? raw.seq
      : fallbackSeq;
  const time = parseTimestampMs(raw.time ?? raw.timestamp) ?? 0;
  const surfaceOp = parseSurfaceOp(raw.surfaceOp);
  return {
    seq,
    type: raw.type,
    time,
    data: raw.data,
    ...(surfaceOp !== undefined ? { surfaceOp } : {}),
  };
}

function isAllNullOrWhitespace(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    if (code !== 0 && code !== 9 && code !== 10 && code !== 13 && code !== 32) return false;
  }
  return true;
}

/**
 * Parse a DSH JSONL buffer (either concatenated Zstandard frames or plaintext JSONL).
 */
export function parseDshJsonlBuffer(
  buffer: Buffer,
  compression: 'zstd' | 'none',
): DshParsedSession {
  let truncated = false;
  const warnings: string[] = [];
  const chunks: string[] = [];

  if (compression === 'zstd') {
    const scan = scanZstdFrames(buffer);
    if (scan.tornStart !== undefined) {
      truncated = true;
      warnings.push(`Incomplete trailing Zstandard frame at byte ${scan.tornStart}`);
    }
    for (const frame of scan.frames) {
      const slice = buffer.subarray(frame.start, frame.end);
      const plain = zstdDecompressSync(slice);
      chunks.push(plain.toString('utf8'));
    }
  } else {
    chunks.push(buffer.toString('utf8'));
  }

  let header: DshHeader | null = null;
  const events: DshSessionEvent[] = [];
  let nextSeq = 0;

  const fullText = chunks.join('');
  const lines = fullText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? '';
    const isLast = i === lines.length - 1;
    if (isAllNullOrWhitespace(rawLine)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      if (isLast) {
        truncated = true;
        warnings.push('Incomplete trailing JSONL line');
        break;
      }
      throw new Error(`Invalid JSON on line ${i + 1} of DSH session log`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Expected JSON object on line ${i + 1} of DSH session log`);
    }
    const record = parsed as Record<string, unknown>;
    if (!header) {
      header = normalizeHeader(record);
      continue;
    }
    const event = normalizeEvent(record, nextSeq);
    if (event) {
      events.push(event);
      nextSeq = event.seq + 1;
    }
  }

  if (!header) {
    throw new Error('DSH session log does not contain a valid session header');
  }
  return { header, events, truncated, warnings };
}

/**
 * Safely read and parse a DSH JSONL session file from disk without following symlinks.
 */
export async function readDshJsonlFile(
  filePath: string,
  compression: 'zstd' | 'none',
  maxBytes = DEFAULT_DSH_MAX_FILE_BYTES,
): Promise<{ parsed: DshParsedSession; identity: string; size: number; mtimeMs: number }> {
  const handle = await open(filePath, constants.O_RDONLY | SAFE_OPEN_FLAGS);
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(`DSH session path is not a regular file: ${filePath}`);
    }
    if (info.size > maxBytes) {
      throw new Error(
        `DSH session file exceeds ${maxBytes} bytes (${info.size} bytes): ${filePath}`,
      );
    }
    const buf = Buffer.allocUnsafe(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await handle.read(buf, offset, info.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const data = offset === info.size ? buf : buf.subarray(0, offset);
    const parsed = parseDshJsonlBuffer(data, compression);
    return {
      parsed,
      identity: fileIdentity(info),
      size: info.size,
      mtimeMs: info.mtimeMs,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Discover SQLite-backed DSH sessions under `<root>/.segments/sessions.sqlite` strictly read-only.
 */
async function discoverDshSqliteArtifacts(
  configuredRoot: string,
  resolvedRoot: string,
  strict = false,
  onPartial?: () => void,
): Promise<DshSessionArtifact[]> {
  const segmentsDir = join(resolvedRoot, '.segments');
  const dbPath = join(segmentsDir, 'sessions.sqlite');
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(dbPath);
  } catch (error) {
    if (isMissingPathError(error)) return [];
    if (strict) throw error;
    onPartial?.();
    return [];
  }
  if (!info.isFile()) return [];
  const actualDbPath = await realpath(dbPath).catch((error) => {
    if (isMissingPathError(error)) return undefined;
    if (strict) throw error;
    onPartial?.();
    return undefined;
  });
  if (!actualDbPath || !isInsideRoot(resolvedRoot, actualDbPath)) return [];

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(actualDbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 1000');
    const hasView = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type IN ('view','table') AND name = 'session_summary'",
      )
      .get();
    if (!hasView) return [];
    const rows = db
      .prepare(
        `SELECT session_id, created_at, event_count, last_event_time
           FROM session_summary
          WHERE session_id IS NOT NULL`,
      )
      .all() as Array<{
      session_id: unknown;
      created_at: unknown;
      event_count: unknown;
      last_event_time: unknown;
    }>;
    const baseId = fileIdentity(info);
    const results: DshSessionArtifact[] = [];
    for (const row of rows) {
      const sessionId = typeof row.session_id === 'string' ? row.session_id : '';
      if (!sessionId) continue;
      const eventCount = Number(row.event_count ?? 0);
      const lastTime = Number(row.last_event_time ?? row.created_at ?? 0);
      results.push({
        backend: 'sqlite',
        root: configuredRoot,
        resolvedRoot,
        path: actualDbPath,
        dir: segmentsDir,
        sessionId,
        identity: `sqlite:${baseId}:${sessionId}`,
        size: Number.isFinite(eventCount) ? eventCount : 0,
        mtimeMs: Number.isFinite(lastTime) ? lastTime : info.mtimeMs,
      });
    }
    return results;
  } catch (error) {
    if (isMissingPathError(error)) return [];
    if (strict) throw error;
    onPartial?.();
    return [];
  } finally {
    db?.close();
  }
}

/**
 * Read one DSH session strictly read-only from `<root>/.segments/sessions.sqlite`.
 */
export function readDshSqliteSession(dbPath: string, sessionId: string): DshParsedSession {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 1000');
    const summaryRow = db
      .prepare(
        `SELECT session_id, created_at, cwd, parent_session, origin, agent_preset, inherited_count
           FROM session_summary
          WHERE session_id = ?`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!summaryRow) {
      throw new Error(`DSH SQLite session not found: ${sessionId}`);
    }
    const createdAt = parseTimestampMs(summaryRow.created_at) ?? 0;
    const header: DshHeader = {
      version: 4,
      id: sessionId,
      createdAt,
      ...(typeof summaryRow.cwd === 'string' && summaryRow.cwd.trim()
        ? { cwd: summaryRow.cwd.trim() }
        : {}),
      ...(typeof summaryRow.parent_session === 'string' && summaryRow.parent_session.trim()
        ? { parentSession: summaryRow.parent_session.trim() }
        : {}),
      ...(typeof summaryRow.origin === 'string' && summaryRow.origin.trim()
        ? { origin: summaryRow.origin.trim() }
        : {}),
      ...(typeof summaryRow.agent_preset === 'string' && summaryRow.agent_preset.trim()
        ? { agentPreset: summaryRow.agent_preset.trim() }
        : {}),
      isSeeded: Number(summaryRow.inherited_count ?? 0) > 0,
      raw: {
        type: 'session',
        version: 4,
        id: sessionId,
        createdAt,
        ...(typeof summaryRow.cwd === 'string' ? { cwd: summaryRow.cwd } : {}),
        ...(typeof summaryRow.parent_session === 'string'
          ? { parentSession: summaryRow.parent_session }
          : {}),
        ...(typeof summaryRow.origin === 'string' ? { origin: summaryRow.origin } : {}),
        ...(typeof summaryRow.agent_preset === 'string'
          ? { agentPreset: summaryRow.agent_preset }
          : {}),
      },
    };

    const eventRows = db
      .prepare(
        `SELECT seq, type, time, surface_op, codec, data
           FROM session_events
          WHERE session_id = ?
          ORDER BY seq ASC`,
      )
      .all(sessionId) as Array<{
      seq: unknown;
      type: unknown;
      time: unknown;
      surface_op: unknown;
      codec: unknown;
      data: unknown;
    }>;

    const events: DshSessionEvent[] = [];
    let truncated = false;
    const warnings: string[] = [];
    let sawCold = false;
    let sawUnreadable = false;

    for (const row of eventRows) {
      const seq = Number(row.seq);
      const type = typeof row.type === 'string' ? row.type : '';
      if (!Number.isSafeInteger(seq) || seq < 0 || !type) continue;
      const time = parseTimestampMs(row.time) ?? createdAt;
      const codec = Number(row.codec ?? 0);
      if (codec === 254) {
        truncated = true;
        sawCold = true;
        continue;
      }
      if (codec === 255) {
        truncated = true;
        sawUnreadable = true;
        continue;
      }
      let data: unknown;
      try {
        if (codec === 0) {
          const text =
            typeof row.data === 'string'
              ? row.data
              : row.data instanceof Uint8Array
                ? Buffer.from(row.data).toString('utf8')
                : '';
          data = text ? JSON.parse(text) : null;
        } else if (codec === 1) {
          if (!(row.data instanceof Uint8Array)) {
            truncated = true;
            sawUnreadable = true;
            continue;
          }
          const plain = zstdDecompressSync(Buffer.from(row.data));
          data = JSON.parse(plain.toString('utf8'));
        } else {
          truncated = true;
          warnings.push(`Unsupported DSH SQLite event codec ${codec} at seq ${seq}`);
          continue;
        }
      } catch {
        truncated = true;
        sawUnreadable = true;
        continue;
      }
      const surfaceOp = parseSurfaceOp(row.surface_op);
      events.push({
        seq,
        type,
        time,
        data,
        ...(surfaceOp !== undefined ? { surfaceOp } : {}),
      });
    }

    if (sawCold) {
      warnings.push('Cold-archived DSH SQLite session payloads are not stored inline');
    }
    if (sawUnreadable) {
      warnings.push('One or more DSH SQLite events could not be decoded');
    }

    return { header, events, truncated, warnings };
  } finally {
    db.close();
  }
}

/**
 * Discover DSH session artifacts across configured roots (both JSONL and read-only SQLite).
 * Skips deletion residue (`~deleting-`), dotfiles, and symlinks escaping the root.
 * When a session exists in both SQLite and retained JSONL under the same root, SQLite wins.
 */
export async function discoverDshSessionArtifacts(
  roots: readonly string[],
  options?: AgentDiscoverOptions,
): Promise<{
  artifacts: DshSessionArtifact[];
  missingRoots: string[];
  partialRoots?: string[];
}> {
  const strict = options?.strict === true;
  const artifacts: DshSessionArtifact[] = [];
  const missingRoots: string[] = [];
  const partialRootSet = new Set<string>();
  const visitedRoots = new Set<string>();
  const markPartial = (configuredRoot: string, resolvedRoot?: string) => {
    partialRootSet.add(configuredRoot);
    if (resolvedRoot) partialRootSet.add(resolvedRoot);
  };

  for (const configuredRoot of roots) {
    let resolvedRoot: string;
    try {
      const rootStat = await lstat(configuredRoot);
      if (!rootStat.isDirectory() && !rootStat.isSymbolicLink()) {
        missingRoots.push(configuredRoot);
        continue;
      }
      resolvedRoot = await realpath(configuredRoot);
      const targetStat = await lstat(resolvedRoot);
      if (!targetStat.isDirectory()) {
        missingRoots.push(configuredRoot);
        continue;
      }
    } catch (error) {
      if (isMissingPathError(error)) {
        missingRoots.push(configuredRoot);
        continue;
      }
      if (strict) throw error;
      markPartial(configuredRoot);
      continue;
    }

    if (visitedRoots.has(resolvedRoot)) continue;
    visitedRoots.add(resolvedRoot);
    const onRootPartial = () => markPartial(configuredRoot, resolvedRoot);

    const sqliteArtifacts = await discoverDshSqliteArtifacts(
      configuredRoot,
      resolvedRoot,
      strict,
      onRootPartial,
    );
    const sqliteSessionIds = new Set(
      sqliteArtifacts.map((a) => a.sessionId).filter((id): id is string => Boolean(id)),
    );
    artifacts.push(...sqliteArtifacts);

    let rootDir: Awaited<ReturnType<typeof opendir>>;
    try {
      rootDir = await opendir(resolvedRoot);
    } catch (error) {
      if (isMissingPathError(error)) continue;
      if (strict) throw error;
      onRootPartial();
      continue;
    }
    try {
      for await (const projectEntry of rootDir) {
        const projectName = projectEntry.name;
        if (projectName.startsWith('.') || isDshDeletionResidue(projectName)) continue;
        if (!projectEntry.isDirectory() || projectEntry.isSymbolicLink()) continue;
        const projectPath = join(resolvedRoot, projectName);
        const actualProjectPath = await realpath(projectPath).catch((error) => {
          if (isMissingPathError(error)) return undefined;
          if (strict) throw error;
          onRootPartial();
          return undefined;
        });
        if (!actualProjectPath || !isInsideRoot(resolvedRoot, actualProjectPath)) continue;

        let projectHandle: Awaited<ReturnType<typeof opendir>>;
        try {
          projectHandle = await opendir(actualProjectPath);
        } catch (error) {
          if (isMissingPathError(error)) continue;
          if (strict) throw error;
          onRootPartial();
          continue;
        }
        try {
          for await (const sessionEntry of projectHandle) {
            const sessionName = sessionEntry.name;
            if (sessionName.startsWith('.') || isDshDeletionResidue(sessionName)) continue;
            if (!sessionEntry.isDirectory() || sessionEntry.isSymbolicLink()) continue;
            const sessionDirPath = join(actualProjectPath, sessionName);
            const actualSessionDir = await realpath(sessionDirPath).catch((error) => {
              if (isMissingPathError(error)) return undefined;
              if (strict) throw error;
              onRootPartial();
              return undefined;
            });
            if (!actualSessionDir || !isInsideRoot(resolvedRoot, actualSessionDir)) continue;

            // Pick the numerically highest canonical generation file in this session directory.
            let best:
              | {
                  filePath: string;
                  version: number;
                  compression: 'zstd' | 'none';
                  identity: string;
                  size: number;
                  mtimeMs: number;
                }
              | undefined;
            let sessionHandle: Awaited<ReturnType<typeof opendir>>;
            try {
              sessionHandle = await opendir(actualSessionDir);
            } catch (error) {
              if (isMissingPathError(error)) continue;
              if (strict) throw error;
              onRootPartial();
              continue;
            }
            try {
              for await (const fileEntry of sessionHandle) {
                if (fileEntry.isSymbolicLink() || !fileEntry.isFile()) continue;
                const parsedName = parseDshLogFilename(fileEntry.name);
                if (!parsedName) continue;
                const candidatePath = join(actualSessionDir, fileEntry.name);
                const info = await lstat(candidatePath).catch((error) => {
                  if (isMissingPathError(error)) return undefined;
                  if (strict) throw error;
                  onRootPartial();
                  return undefined;
                });
                if (!info?.isFile()) continue;
                const isBetter =
                  !best ||
                  parsedName.version > best.version ||
                  (parsedName.version === best.version &&
                    ((parsedName.compression === 'zstd' && best.compression !== 'zstd') ||
                      (parsedName.compression === best.compression &&
                        info.mtimeMs > best.mtimeMs)));
                if (isBetter) {
                  best = {
                    filePath: candidatePath,
                    version: parsedName.version,
                    compression: parsedName.compression,
                    identity: fileIdentity(info),
                    size: info.size,
                    mtimeMs: info.mtimeMs,
                  };
                }
              }
            } finally {
              await sessionHandle.close().catch(() => {});
            }

            if (!best) continue;
            // If SQLite holds sessions in this root, we will check sessionId overlap once header is read,
            // or skip immediately when the unescaped directory name directly matches a SQLite sessionId.
            if (sqliteSessionIds.has(sessionName)) continue;
            artifacts.push({
              backend: 'jsonl',
              root: configuredRoot,
              resolvedRoot,
              path: best.filePath,
              dir: actualSessionDir,
              compression: best.compression,
              version: best.version,
              identity: best.identity,
              size: best.size,
              mtimeMs: best.mtimeMs,
            });
          }
        } finally {
          await projectHandle.close().catch(() => {});
        }
      }
    } finally {
      await rootDir.close().catch(() => {});
    }
  }

  return {
    artifacts,
    missingRoots,
    ...(partialRootSet.size > 0 ? { partialRoots: [...partialRootSet] } : {}),
  };
}

/**
 * Convert DSH's disjoint `TokenUsage` (`inputTokens` = uncached input only) into Context Loom's
 * canonical OpenAI-style `usage` object where `prompt_tokens` includes cache read + cache write.
 */
export function canonicalDshUsage(raw: unknown): Record<string, unknown> | null {
  const usage = object(raw);
  const nonNegInt = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
  const input = nonNegInt(usage.inputTokens);
  const output = nonNegInt(usage.outputTokens);
  if (input === null || output === null) return null;
  const cacheRead = nonNegInt(usage.cacheReadTokens) ?? 0;
  const cacheWrite = nonNegInt(usage.cacheWriteTokens) ?? 0;
  const reasoning = nonNegInt(usage.reasoningTokens);
  const promptTokens = input + cacheRead + cacheWrite;
  const reportedTotal = nonNegInt(usage.totalTokens);
  const totalTokens =
    reportedTotal !== null && reportedTotal >= promptTokens + output
      ? reportedTotal
      : promptTokens + output;

  return {
    prompt_tokens: promptTokens,
    completion_tokens: output,
    total_tokens: totalTokens,
    prompt_tokens_details: {
      cached_tokens: cacheRead,
      cache_write_tokens: cacheWrite,
    },
    ...(reasoning !== null && reasoning > 0
      ? { completion_tokens_details: { reasoning_tokens: reasoning } }
      : {}),
    dsh: {
      inputTokens: input,
      outputTokens: output,
      ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
      ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
      ...(reasoning !== null && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
      ...(reportedTotal !== null ? { totalTokens: reportedTotal } : {}),
    },
  };
}

function formatImagePlaceholder(block: Record<string, unknown>): string {
  const attachment = object(block.attachment);
  const name =
    typeof attachment.name === 'string' && attachment.name
      ? attachment.name
      : typeof attachment.path === 'string' && attachment.path
        ? attachment.path
        : typeof attachment.id === 'string' && attachment.id
          ? attachment.id
          : 'image';
  const mime = typeof attachment.mimeType === 'string' ? attachment.mimeType : '';
  const suffix = block.offloaded === true ? ', offloaded' : '';
  return `[Image attachment: ${name}${mime ? ` (${mime})` : ''}${suffix}]`;
}

function formatFilePlaceholder(block: Record<string, unknown>): string {
  const attachment = object(block.attachment);
  const name =
    typeof attachment.name === 'string' && attachment.name
      ? attachment.name
      : typeof attachment.path === 'string' && attachment.path
        ? attachment.path
        : 'file';
  const size = typeof attachment.size === 'number' ? `, ${attachment.size} bytes` : '';
  return `[File attachment: ${name}${size}]`;
}

function canonicalDshContentBlocks(
  rawContent: unknown,
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool',
): {
  content: string | Record<string, unknown>[];
  toolCalls: Record<string, unknown>[];
  reasoning: string[];
} {
  if (typeof rawContent === 'string') {
    return { content: rawContent, toolCalls: [], reasoning: [] };
  }
  if (!Array.isArray(rawContent)) {
    return { content: '', toolCalls: [], reasoning: [] };
  }
  const parts: Record<string, unknown>[] = [];
  const toolCalls: Record<string, unknown>[] = [];
  const reasoning: string[] = [];

  for (const item of rawContent) {
    const block = object(item);
    const type = block.type;
    if (type === 'text' && typeof block.text === 'string') {
      parts.push({ type: 'text', text: block.text });
    } else if (type === 'reasoning' && typeof block.text === 'string') {
      if (block.text) reasoning.push(block.text);
    } else if (type === 'tool-call') {
      const id = typeof block.id === 'string' ? block.id : '';
      const name = typeof block.name === 'string' ? block.name : '';
      const rawArgs = block.arguments;
      const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
      toolCalls.push({
        ...(id ? { id } : {}),
        type: 'function',
        function: { name, arguments: args },
      });
    } else if (type === 'image') {
      parts.push({ type: 'text', text: formatImagePlaceholder(block) });
    } else if (type === 'file') {
      parts.push({ type: 'text', text: formatFilePlaceholder(block) });
    } else if (type === 'tool-addition' && typeof block.toolName === 'string') {
      parts.push({ type: 'text', text: `[Tool added: ${block.toolName}]` });
    } else if (type === 'tool-removal' && typeof block.toolName === 'string') {
      parts.push({ type: 'text', text: `[Tool removed: ${block.toolName}]` });
    } else if (typeof block.text === 'string') {
      parts.push({ type: 'text', text: block.text });
    }
  }

  if (
    role === 'system' &&
    parts.every((part) => part.type === 'text' && typeof part.text === 'string')
  ) {
    return {
      content: parts.map((part) => String(part.text)).join('\n\n'),
      toolCalls,
      reasoning,
    };
  }
  return { content: parts, toolCalls, reasoning };
}

function canonicalDshMessage(
  event: DshSessionEvent,
  toolNamesByCallId: ReadonlyMap<string, string>,
): Record<string, unknown> | null {
  const data = object(event.data);
  if (event.type === 'user/message') {
    const { content } = canonicalDshContentBlocks(data.content, 'user');
    return { role: 'user', content };
  }
  if (event.type === 'system/message') {
    const message = object(data.message);
    if (!Array.isArray(message.content) || message.content.length === 0) return null;
    const { content } = canonicalDshContentBlocks(message.content, 'system');
    return { role: 'system', content };
  }
  if (event.type === 'developer/message') {
    const message = object(data.message);
    if (!Array.isArray(message.content) || message.content.length === 0) return null;
    const { content } = canonicalDshContentBlocks(message.content, 'developer');
    return { role: 'developer', content };
  }
  if (event.type === 'assistant/message') {
    const message = object(data.message);
    if (!Array.isArray(message.content) || message.content.length === 0) return null;
    const { content, toolCalls, reasoning } = canonicalDshContentBlocks(
      message.content,
      'assistant',
    );
    const converted: Record<string, unknown> = { role: 'assistant', content };
    if (toolCalls.length) converted.tool_calls = toolCalls;
    if (reasoning.length) converted.reasoning_content = reasoning.join('\n');
    return dedupeReasoningAliases(converted);
  }
  if (event.type === 'tool/result') {
    const message = object(data.message);
    const source = object(message.source);
    const callId = typeof source.callId === 'string' ? source.callId : undefined;
    const toolName = callId ? toolNamesByCallId.get(callId) : undefined;
    const { content } = canonicalDshContentBlocks(message.content, 'tool');
    let finalContent = content;
    if (
      Array.isArray(finalContent) &&
      finalContent.length === 0 &&
      message.isError === true &&
      typeof object(data.error).reason === 'string'
    ) {
      finalContent = [{ type: 'text', text: String(object(data.error).reason) }];
    }
    return {
      role: 'tool',
      ...(callId ? { tool_call_id: callId } : {}),
      ...(toolName ? { name: toolName } : {}),
      content: finalContent,
    };
  }
  return null;
}

function canonicalDshTool(raw: Record<string, unknown>): Record<string, unknown> | null {
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) return null;
  const fn: Record<string, unknown> = {
    name,
    description: typeof raw.description === 'string' ? raw.description : '',
    parameters:
      raw.parameters && typeof raw.parameters === 'object' && !Array.isArray(raw.parameters)
        ? raw.parameters
        : {},
  };
  return { type: 'function', function: fn };
}

function extractDshResponseId(assistantMessage: Record<string, unknown>): string | null {
  const source = object(assistantMessage.source);
  const replay = object(source.replayState);
  const response = object(replay.response);
  for (const candidate of [response.id, response.responseId, response.response_id]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

function applySurfaceOp(nodes: number[], event: DshSessionEvent): void {
  if (!SURFACE_EVENT_TYPES.has(event.type)) return;
  const op = event.surfaceOp;
  if (!op || op === 'append') {
    nodes.push(event.seq);
    return;
  }
  const { startSeq, endSeq } = op;
  let insertAt = -1;
  const next: number[] = [];
  for (const existing of nodes) {
    if (existing >= startSeq && existing <= endSeq) {
      if (insertAt < 0) insertAt = next.length;
      continue;
    }
    next.push(existing);
  }
  if (insertAt < 0) next.push(event.seq);
  else next.splice(insertAt, 0, event.seq);
  nodes.length = 0;
  nodes.push(...next);
}

function deterministicDshRequestId(sessionId: string, seq: number): string {
  const digest = createHash('sha256').update(`dsh-request\0${sessionId}\0${seq}`).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

/**
 * Reconstruct canonical Context Loom request turns and session metadata from a parsed DSH session.
 */
export function reconstructDshSession(
  parsed: DshParsedSession,
  sourceId: string,
): DshReconstructedSession {
  const { header, events, truncated, warnings } = parsed;
  const sessionId = header.id;
  const surfaceNodes: number[] = [];
  const eventBySeq = new Map<number, DshSessionEvent>();
  const toolNamesByCallId = new Map<string, string>();
  const headerToolsBySeq = new Map<number, Map<string, Record<string, unknown>>>();
  let activeTools = new Map<string, Record<string, unknown>>();
  let currentModel: string | null = null;
  let currentProvider: string | null = null;
  let sessionName: string | null = null;
  const humanUserMessages: Record<string, unknown>[] = [];
  let maxTimeMs = header.createdAt;

  type HashedUnit = { value: Record<string, unknown>; hash: string };
  const messageUnitCache = new Map<number, HashedUnit | null>();
  const toolUnitCache = new WeakMap<Record<string, unknown>, HashedUnit>();

  const getMessageUnit = (seq: number): HashedUnit | null => {
    if (messageUnitCache.has(seq)) return messageUnitCache.get(seq) ?? null;
    const ev = eventBySeq.get(seq);
    if (!ev) return null;
    const msg = canonicalDshMessage(ev, toolNamesByCallId);
    if (!msg) {
      messageUnitCache.set(seq, null);
      return null;
    }
    const unit: HashedUnit = {
      value: msg,
      hash: createHash('sha256').update(JSON.stringify(msg)).digest('hex'),
    };
    messageUnitCache.set(seq, unit);
    return unit;
  };

  const getToolUnit = (tool: Record<string, unknown>): HashedUnit => {
    const cached = toolUnitCache.get(tool);
    if (cached) return cached;
    const unit: HashedUnit = {
      value: tool,
      hash: createHash('sha256').update(JSON.stringify(tool)).digest('hex'),
    };
    toolUnitCache.set(tool, unit);
    return unit;
  };

  // Pre-scan title and first human prompt so even earlier turns carry consistent metadata.
  for (const event of events) {
    if (event.time > maxTimeMs) maxTimeMs = event.time;
    if (event.type === 'session/title') {
      const title = object(event.data).title;
      if (typeof title === 'string' && title.trim()) {
        sessionName = title.trim();
      }
    } else if (event.type === 'user/message') {
      const data = object(event.data);
      const sourceKind = object(data.source).kind;
      if (sourceKind === undefined || sourceKind === 'user') {
        const rawContent = data.content;
        if (typeof rawContent === 'string') {
          humanUserMessages.push({ role: 'user', content: rawContent });
        } else if (Array.isArray(rawContent)) {
          const textParts = rawContent
            .map((item) => object(item))
            .filter((block) => block.type === 'text' && typeof block.text === 'string')
            .map((block) => ({ type: 'text', text: String(block.text) }));
          if (textParts.length) {
            humanUserMessages.push({ role: 'user', content: textParts });
          }
        }
      }
    }
  }
  const firstUser = firstUserTitle(humanUserMessages);

  const turns: DshRequestImport[] = [];
  let sumInput = 0;
  let sumOutput = 0;
  let sumCacheRead = 0;
  let sumCacheWrite = 0;
  let sumTotal = 0;
  let sawUsage = false;

  for (const event of events) {
    eventBySeq.set(event.seq, event);
    const data = object(event.data);

    if (event.type === 'request/header') {
      const epochHeader = object(data.header);
      const config = object(epochHeader.config);
      if (typeof config.model === 'string' && config.model.trim()) {
        currentModel = config.model.trim();
      }
      if (typeof config.provider === 'string' && config.provider.trim()) {
        currentProvider = config.provider.trim();
      }
      const toolMap = new Map<string, Record<string, unknown>>();
      if (Array.isArray(epochHeader.tools)) {
        for (const rawTool of epochHeader.tools) {
          const canonical = canonicalDshTool(object(rawTool));
          if (canonical) {
            const name = String(object(canonical.function).name);
            toolMap.set(name, canonical);
          }
        }
      }
      headerToolsBySeq.set(event.seq, toolMap);
      activeTools = new Map(toolMap);
      continue;
    }

    if (event.type === 'request/context') {
      if (typeof data.model === 'string' && data.model.trim()) {
        currentModel = data.model.trim();
      }
      if (typeof data.provider === 'string' && data.provider.trim()) {
        currentProvider = data.provider.trim();
      }
      continue;
    }

    if (event.type === 'tool/call') {
      const callId = typeof data.callId === 'string' ? data.callId : '';
      const name = typeof data.name === 'string' ? data.name : '';
      if (callId && name) toolNamesByCallId.set(callId, name);
      continue;
    }

    if (event.type === 'developer/message') {
      const msg = object(data.message);
      const headerSeq =
        typeof data.headerSeq === 'number' && Number.isSafeInteger(data.headerSeq)
          ? data.headerSeq
          : undefined;
      const referencedTools = headerSeq !== undefined ? headerToolsBySeq.get(headerSeq) : undefined;
      if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
          const block = object(item);
          if (block.type === 'tool-addition' && typeof block.toolName === 'string') {
            const added = referencedTools?.get(block.toolName);
            if (added) activeTools.set(block.toolName, added);
          } else if (block.type === 'tool-removal' && typeof block.toolName === 'string') {
            activeTools.delete(block.toolName);
          }
        }
      }
      applySurfaceOp(surfaceNodes, event);
      continue;
    }

    if (event.type === 'assistant/message') {
      const assistant = object(data.message);
      if (Array.isArray(assistant.content)) {
        for (const item of assistant.content) {
          const block = object(item);
          if (
            block.type === 'tool-call' &&
            typeof block.id === 'string' &&
            typeof block.name === 'string'
          ) {
            toolNamesByCallId.set(block.id, block.name);
          }
        }
      }

      const sourceMeta = object(assistant.source);
      const model =
        typeof sourceMeta.model === 'string' && sourceMeta.model.trim()
          ? sourceMeta.model.trim()
          : currentModel;
      const provider =
        typeof sourceMeta.provider === 'string' && sourceMeta.provider.trim()
          ? sourceMeta.provider.trim()
          : currentProvider;
      if (model) currentModel = model;
      if (provider) currentProvider = provider;

      const messageUnits: HashedUnit[] = [];
      for (const nodeSeq of surfaceNodes) {
        const unit = getMessageUnit(nodeSeq);
        if (unit) messageUnits.push(unit);
      }
      const toolUnits = [...activeTools.values()].map(getToolUnit);

      const unitHashes = {
        messages: messageUnits.map((u) => u.hash),
        tools: toolUnits.map((u) => u.hash),
      };
      const request: RequestBody = {
        ...(model ? { model } : {}),
        messages: messageUnits.map((u) => u.value),
        ...(toolUnits.length ? { tools: toolUnits.map((u) => u.value) } : {}),
      };

      const replyCanonical = canonicalDshMessage(event, toolNamesByCallId) ?? {
        role: 'assistant',
        content: [],
      };
      const usage = canonicalDshUsage(data.usage);
      if (usage) {
        const dshUsage = object(usage.dsh);
        sawUsage = true;
        sumInput += Number(dshUsage.inputTokens ?? 0);
        sumOutput += Number(dshUsage.outputTokens ?? 0);
        sumCacheRead += Number(dshUsage.cacheReadTokens ?? 0);
        sumCacheWrite += Number(dshUsage.cacheWriteTokens ?? 0);
        sumTotal += Number(usage.total_tokens ?? 0);
      }

      const interrupted = data.interrupted === true;
      const status: 'complete' | 'interrupted' = interrupted ? 'interrupted' : 'complete';
      const responseId = extractDshResponseId(assistant);
      const createdAtMs = event.time > 0 ? event.time : header.createdAt;
      const createdAt = new Date(createdAtMs).toISOString();
      const response = {
        messages: [replyCanonical],
        model,
        responseId,
        usage,
        complete: !interrupted,
        parseError: false,
        upstreamError: interrupted ? 'DSH turn was interrupted mid-stream' : null,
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
      const turnNum =
        typeof data.turn === 'number' && Number.isSafeInteger(data.turn) ? data.turn : null;
      const stepNum =
        typeof data.step === 'number' && Number.isSafeInteger(data.step) ? data.step : null;

      turns.push({
        id: deterministicDshRequestId(sessionId, event.seq),
        sourceId,
        sessionId,
        seq: event.seq,
        turn: turnNum,
        step: stepNum,
        createdAt,
        contentHash,
        unitHashes,
        request,
        response,
        status,
        summary: {
          source: 'dsh-history',
          client: 'dsh',
          ...(provider ? { provider } : {}),
          ...(header.cwd ? { cwd: header.cwd } : {}),
          ...(header.origin ? { origin: header.origin } : {}),
          ...(header.parentSession ? { parentSession: header.parentSession } : {}),
          ...(sessionName ? { sessionName } : {}),
          ...(firstUser ? { firstUser } : {}),
          ...(model ? { model } : {}),
          responseId,
          responseModel: model,
          usage,
          complete: !interrupted,
          dshHistory: {
            sourceId,
            seq: event.seq,
            turn: turnNum,
            step: stepNum,
            contentHash,
            reconstructed: true,
          },
        },
      });

      applySurfaceOp(surfaceNodes, event);
      continue;
    }

    if (SURFACE_EVENT_TYPES.has(event.type)) {
      applySurfaceOp(surfaceNodes, event);
    }
  }

  return {
    sessionId,
    header,
    sessionName,
    firstUser,
    cwd: header.cwd ?? null,
    origin: header.origin ?? null,
    parentSession: header.parentSession ?? null,
    lastModel: currentModel,
    lastProvider: currentProvider,
    updatedAt: new Date(maxTimeMs).toISOString(),
    replies: turns.length,
    inputTokens: sawUsage ? sumInput : null,
    outputTokens: sawUsage ? sumOutput : null,
    cacheReadTokens: sawUsage ? sumCacheRead : null,
    cacheWriteTokens: sawUsage ? sumCacheWrite : null,
    totalTokens: sawUsage ? sumTotal : null,
    turns,
    truncated,
    warnings,
  };
}
