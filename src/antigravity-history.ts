import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type AgentDiscoverOptions,
  type CanonicalTurn,
  isMissingPathError,
} from './agent-history.ts';
import { titlePreview } from './session-title.ts';
import type { RequestBody } from './storage-types.ts';

export const ANTIGRAVITY_TRANSCRIPT_FULL = 'transcript_full.jsonl';
export const ANTIGRAVITY_TRANSCRIPT_COMPACT = 'transcript.jsonl';
const MAX_TRANSCRIPT_BYTES = 128 * 1024 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 128 * 1024;

export type AntigravitySurface = 'cli' | 'app' | 'ide' | 'custom';

export interface AntigravitySubagentLink {
  childSessionId: string;
  parentSessionId: string;
  typeName: string | null;
  role: string | null;
  workspacePath: string | null;
}

export interface AntigravitySessionArtifact {
  root: string;
  resolvedRoot: string;
  surface: AntigravitySurface;
  sessionId: string;
  path: string;
  dir: string;
  identity: string;
  size: number;
  mtimeMs: number;
  parentSession: string | null;
  subagentRole: string | null;
  workspacePath: string | null;
}

export interface AntigravityTranscriptEntry {
  stepIndex: number;
  type: string;
  source: string | null;
  status: string | null;
  createdAtMs: number;
  model: string | null;
  content: string | null;
  thinking: string | null;
  toolCalls: Array<{ name: string; args: unknown }>;
  mediaCount: number;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
  exitCode: number | null;
  error: string | null;
  errorCode: number | null;
}

export interface AntigravityParsedSession {
  sessionId: string;
  surface: AntigravitySurface;
  cwd: string | null;
  sessionName: string | null;
  parentSession: string | null;
  subagentRole: string | null;
  entries: AntigravityTranscriptEntry[];
  truncated: boolean;
  warnings: string[];
}

export interface AntigravityReconstructedSession {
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
 * Resolve Antigravity's global customization config directory (`~/.gemini/config` or
 * `ANTIGRAVITY_CONFIG_DIR`).
 */
export function getAntigravityConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.ANTIGRAVITY_CONFIG_DIR?.trim();
  if (explicit) return expandHome(explicit);
  return join(homedir(), '.gemini', 'config');
}

/**
 * Resolve default Antigravity app data directories across CLI, App 2.0, and IDE extensions.
 */
export function defaultAntigravityBrainRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const baseGemini = join(resolve(home), '.gemini');
  return [
    join(baseGemini, 'antigravity-cli', 'brain'),
    join(baseGemini, 'antigravity', 'brain'),
    join(baseGemini, 'antigravity-ide', 'brain'),
  ];
}

/**
 * Normalize a configured root so callers may supply either `<appDataDir>` (e.g.
 * `~/.gemini/antigravity-cli`) or `<appDataDir>/brain`.
 */
export function normalizeBrainRoot(candidate: string): string {
  const resolved = resolve(candidate);
  if (basename(resolved).toLowerCase() === 'brain') return resolved;
  const nestedBrain = join(resolved, 'brain');
  if (existsSync(nestedBrain)) return nestedBrain;
  return resolved;
}

/**
 * Return all configured Antigravity brain roots: the default CLI / App / IDE directories
 * plus any explicit `ANTIGRAVITY_BRAIN_DIR` or `LOOM_ANTIGRAVITY_SESSION_DIRS`.
 */
export function configuredAntigravityRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (candidate: string) => {
    const resolved = normalizeBrainRoot(candidate);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  };

  const explicitBrain = env.ANTIGRAVITY_BRAIN_DIR?.trim();
  if (explicitBrain) {
    push(expandHome(explicitBrain));
  } else {
    for (const root of defaultAntigravityBrainRoots(env)) {
      push(root);
    }
  }

  for (const part of (env.LOOM_ANTIGRAVITY_SESSION_DIRS ?? '').split(delimiter)) {
    const trimmed = part.trim();
    if (trimmed) push(expandHome(trimmed));
  }

  return out;
}

export function inferAntigravitySurface(rootPath: string): AntigravitySurface {
  const normalized = rootPath.replaceAll('\\', '/').toLowerCase();
  if (normalized.includes('/antigravity-cli/') || normalized.endsWith('/antigravity-cli')) {
    return 'cli';
  }
  if (normalized.includes('/antigravity-ide/') || normalized.endsWith('/antigravity-ide')) {
    return 'ide';
  }
  if (normalized.includes('/antigravity/') || normalized.endsWith('/antigravity')) {
    return 'app';
  }
  return 'custom';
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
    return value > 1e12 ? Math.trunc(value) : Math.trunc(value * 1000);
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function uriToFilePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  return trimmed;
}

/**
 * Convert Antigravity per-step token counts (`input_tokens` uncached, `cache_read_tokens`,
 * `output_tokens`) into Context Loom's OpenAI-canonical usage shape where `prompt_tokens`
 * includes cached tokens.
 */
export function normalizeAntigravityUsage(raw: {
  inputTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
}): Record<string, unknown> | null {
  const uncached = raw.inputTokens;
  const cacheRead = raw.cacheReadTokens;
  const output = raw.outputTokens;
  if (uncached === null && cacheRead === null && output === null) return null;

  const promptTokens =
    uncached !== null || cacheRead !== null ? (uncached ?? 0) + (cacheRead ?? 0) : undefined;
  const completionTokens = output ?? undefined;
  const totalTokens =
    promptTokens !== undefined && completionTokens !== undefined
      ? promptTokens + completionTokens
      : undefined;

  return {
    ...(promptTokens !== undefined ? { prompt_tokens: promptTokens } : {}),
    ...(completionTokens !== undefined ? { completion_tokens: completionTokens } : {}),
    ...(totalTokens !== undefined ? { total_tokens: totalTokens } : {}),
    ...(cacheRead !== null
      ? {
          prompt_tokens_details: { cached_tokens: cacheRead },
          cached_tokens: cacheRead,
        }
      : {}),
  };
}

export function inferAntigravityProvider(model: string | null): string {
  const lower = (model ?? '').trim().toLowerCase();
  if (!lower) return 'antigravity';
  if (
    lower.startsWith('gemini') ||
    lower.includes('neon') ||
    lower.includes('helium') ||
    lower.includes('carbon') ||
    lower.includes('hydrogen') ||
    lower.includes('argon') ||
    lower.includes('orchestrator')
  ) {
    return 'google';
  }
  if (lower.startsWith('claude')) return 'anthropic';
  if (
    lower.startsWith('gpt-') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('o4')
  ) {
    return 'openai';
  }
  return 'antigravity';
}

const USER_REQUEST_TAG_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/iu;
const ADDITIONAL_METADATA_RE = /\n?<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/giu;
const USER_SETTINGS_CHANGE_RE = /\n?<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/giu;
const CONTEXT_SUMMARY_RE = /<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/giu;

/**
 * Extract clean user prompt text from Antigravity's `<USER_REQUEST>` wrapper while
 * keeping raw text intact for unwrapped entries.
 */
export function extractAntigravityUserText(rawContent: string): string {
  const match = USER_REQUEST_TAG_RE.exec(rawContent);
  if (match && typeof match[1] === 'string') {
    return match[1].trim();
  }
  return rawContent
    .replace(ADDITIONAL_METADATA_RE, '')
    .replace(USER_SETTINGS_CHANGE_RE, '')
    .replace(CONTEXT_SUMMARY_RE, '')
    .trim();
}

function readSubagentMetadata(
  conversationDir: string,
  parentSessionId: string,
): { links: AntigravitySubagentLink[]; parentWorkspace: string | null } {
  const subagentsDir = join(conversationDir, '.system_generated', 'subagents');
  const links: AntigravitySubagentLink[] = [];
  let parentWorkspace: string | null = null;
  if (!existsSync(subagentsDir)) return { links, parentWorkspace };
  let entries: string[];
  try {
    entries = readdirSync(subagentsDir);
  } catch {
    return { links, parentWorkspace };
  }
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(subagentsDir, name), 'utf8')) as Record<
        string,
        unknown
      >;
      const childId = nonblankString(parsed.conversationId);
      const descriptor =
        parsed.subagentDescriptor &&
        typeof parsed.subagentDescriptor === 'object' &&
        !Array.isArray(parsed.subagentDescriptor)
          ? (parsed.subagentDescriptor as Record<string, unknown>)
          : null;
      const uris = Array.isArray(parsed.workspaceUris) ? parsed.workspaceUris : [];
      const workspacePath = uris.map(uriToFilePath).find((v): v is string => Boolean(v)) ?? null;
      if (!parentWorkspace && workspacePath) parentWorkspace = workspacePath;
      if (childId) {
        links.push({
          childSessionId: childId,
          parentSessionId,
          typeName: nonblankString(descriptor?.typeName),
          role: nonblankString(descriptor?.role),
          workspacePath,
        });
      }
    } catch {
      // Ignore malformed or mid-write subagent metadata files.
    }
  }
  return { links, parentWorkspace };
}

/**
 * Build a versioned identity including device+inode (`dev:ino`) and content-change dimensions
 * (`size:mtimeMs`) so deferred Trash purge guards and trashed-session revive detect in-place
 * transcript appends reliably across filesystems and Windows 64-bit NTFS inodes.
 */
function fileIdentity(stat: {
  dev?: number | bigint;
  ino?: number | bigint;
  size: number | bigint;
  mtimeMs: number | bigint;
}): string {
  return `v1:${String(stat.dev ?? 0)}:${String(stat.ino ?? 0)}:${String(stat.size)}:${Math.trunc(Number(stat.mtimeMs))}`;
}

/**
 * Discover all Antigravity conversation transcripts under the configured brain roots
 * strictly read-only, resolving subagent lineage from `.system_generated/subagents/*.json`.
 */
export async function discoverAntigravitySessionArtifacts(
  roots: readonly string[],
  options?: AgentDiscoverOptions,
): Promise<{
  artifacts: AntigravitySessionArtifact[];
  missingRoots: string[];
  partialRoots?: string[];
}> {
  const strict = options?.strict === true;
  const rawTargetSession = options?.sessionId?.trim();
  const targetSessionId =
    rawTargetSession &&
    !rawTargetSession.startsWith('.') &&
    !rawTargetSession.includes('/') &&
    !rawTargetSession.includes('\\') &&
    rawTargetSession !== '..'
      ? rawTargetSession
      : undefined;
  const artifacts: AntigravitySessionArtifact[] = [];
  const missingRoots: string[] = [];
  const partialRootSet = new Set<string>();
  const seenResolvedRoots = new Set<string>();
  const subagentByChild = new Map<string, AntigravitySubagentLink>();
  const workspaceBySession = new Map<string, string>();
  const markPartial = (rawRoot: string, resolvedRoot?: string) => {
    partialRootSet.add(rawRoot);
    if (resolvedRoot) partialRootSet.add(resolvedRoot);
  };

  for (const rawRoot of roots) {
    const normalizedRoot = normalizeBrainRoot(rawRoot);
    let resolvedRoot: string;
    try {
      resolvedRoot = await realpath(normalizedRoot);
    } catch (error) {
      if (isMissingPathError(error)) {
        missingRoots.push(rawRoot);
        continue;
      }
      if (strict) throw error;
      markPartial(rawRoot);
      continue;
    }
    if (seenResolvedRoots.has(resolvedRoot)) continue;
    seenResolvedRoots.add(resolvedRoot);

    let rootStat: Awaited<ReturnType<typeof lstat>>;
    try {
      rootStat = await lstat(resolvedRoot);
    } catch (error) {
      if (isMissingPathError(error)) {
        missingRoots.push(rawRoot);
        continue;
      }
      if (strict) throw error;
      markPartial(rawRoot, resolvedRoot);
      continue;
    }
    if (!rootStat.isDirectory()) continue;

    let convNames: string[];
    if (targetSessionId) {
      convNames = [targetSessionId];
    } else {
      try {
        convNames = readdirSync(resolvedRoot);
      } catch (error) {
        if (isMissingPathError(error)) continue;
        if (strict) throw error;
        markPartial(rawRoot, resolvedRoot);
        continue;
      }
    }

    const surface = inferAntigravitySurface(resolvedRoot);

    for (const convName of convNames) {
      if (!convName || convName.startsWith('.')) continue;
      const convDir = join(resolvedRoot, convName);
      let convStat: Awaited<ReturnType<typeof lstat>>;
      try {
        convStat = await lstat(convDir);
      } catch (error) {
        if (isMissingPathError(error)) continue;
        if (strict) throw error;
        markPartial(rawRoot, resolvedRoot);
        continue;
      }
      if (!convStat.isDirectory() || convStat.isSymbolicLink()) continue;

      const { links, parentWorkspace } = readSubagentMetadata(convDir, convName);
      if (parentWorkspace && !workspaceBySession.has(convName)) {
        workspaceBySession.set(convName, parentWorkspace);
      }
      for (const link of links) {
        subagentByChild.set(link.childSessionId, link);
        if (link.workspacePath && !workspaceBySession.has(link.childSessionId)) {
          workspaceBySession.set(link.childSessionId, link.workspacePath);
        }
      }

      const logsDir = join(convDir, '.system_generated', 'logs');
      const fullPath = join(logsDir, ANTIGRAVITY_TRANSCRIPT_FULL);
      const compactPath = join(logsDir, ANTIGRAVITY_TRANSCRIPT_COMPACT);
      let transcriptPath: string | null = null;
      let transcriptStat: {
        dev: bigint;
        ino: bigint;
        size: bigint;
        mtimeMs: bigint;
      } | null = null;

      for (const candidate of [fullPath, compactPath]) {
        try {
          const st = await lstat(candidate, { bigint: true });
          if (st.isFile() && !st.isSymbolicLink() && st.size > 0n) {
            transcriptPath = candidate;
            transcriptStat = st;
            break;
          }
        } catch (error) {
          if (!isMissingPathError(error)) {
            if (strict) throw error;
            markPartial(rawRoot, resolvedRoot);
          }
          // Try fallback transcript path.
        }
      }
      if (!transcriptPath || !transcriptStat) continue;

      artifacts.push({
        root: rawRoot,
        resolvedRoot,
        surface,
        sessionId: convName,
        path: transcriptPath,
        dir: dirname(transcriptPath),
        identity: fileIdentity(transcriptStat),
        size: Number(transcriptStat.size),
        mtimeMs: Number(transcriptStat.mtimeMs),
        parentSession: null,
        subagentRole: null,
        workspacePath: null,
      });
    }
  }

  // Attach discovered parent/child subagent links and workspace paths in a second pass.
  for (const artifact of artifacts) {
    const link = subagentByChild.get(artifact.sessionId);
    if (link) {
      artifact.parentSession = link.parentSessionId;
      artifact.subagentRole = link.role ?? link.typeName;
    }
    const ws = workspaceBySession.get(artifact.sessionId);
    if (ws) artifact.workspacePath = ws;
  }

  return {
    artifacts,
    missingRoots,
    ...(partialRootSet.size > 0 ? { partialRoots: [...partialRootSet] } : {}),
  };
}

function readBoundedFilePrefix(
  filePath: string,
  maxBytes: number,
): {
  text: string;
  truncated: boolean;
} {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(maxBytes + 2, 1024 * 1024));
    const chunks: Buffer[] = [];
    let total = 0;
    let truncated = false;
    let overflow: Buffer = Buffer.alloc(0);
    while (total <= maxBytes) {
      const toRead = Math.min(buf.length, maxBytes - total + 2);
      const bytesRead = readSync(fd, buf, 0, toRead, total);
      if (bytesRead <= 0) break;
      if (total + bytesRead > maxBytes) {
        const keep = maxBytes - total;
        chunks.push(Buffer.from(buf.subarray(0, keep)));
        overflow = Buffer.from(buf.subarray(keep, bytesRead));
        total = maxBytes;
        truncated = true;
        break;
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      total += bytesRead;
    }
    let text = Buffer.concat(chunks, total).toString('utf8');
    if (truncated) {
      const endsAtLineBoundary =
        overflow[0] === 0x0a ||
        (overflow[0] === 0x0d && (overflow.length < 2 || overflow[1] === 0x0a));
      if (!endsAtLineBoundary) {
        const lastNewline = text.lastIndexOf('\n');
        text = lastNewline >= 0 ? text.slice(0, lastNewline) : '';
      }
    }
    return { text, truncated };
  } finally {
    closeSync(fd);
  }
}

function truncateToolOutput(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n... [truncated ${text.length - MAX_TOOL_OUTPUT_CHARS} chars]`;
}

async function readBoundedFilePrefixAsync(
  filePath: string,
  maxBytes: number,
): Promise<{
  text: string;
  truncated: boolean;
}> {
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(maxBytes + 2, 1024 * 1024));
    const chunks: Buffer[] = [];
    let total = 0;
    let truncated = false;
    let overflow: Buffer = Buffer.alloc(0);
    while (total <= maxBytes) {
      const toRead = Math.min(buf.length, maxBytes - total + 2);
      const { bytesRead } = await fh.read(buf, 0, toRead, total);
      if (bytesRead <= 0) break;
      if (total + bytesRead > maxBytes) {
        const keep = maxBytes - total;
        chunks.push(Buffer.from(buf.subarray(0, keep)));
        overflow = Buffer.from(buf.subarray(keep, bytesRead));
        total = maxBytes;
        truncated = true;
        break;
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      total += bytesRead;
    }
    let text = Buffer.concat(chunks, total).toString('utf8');
    if (truncated) {
      const endsAtLineBoundary =
        overflow[0] === 0x0a ||
        (overflow[0] === 0x0d && (overflow.length < 2 || overflow[1] === 0x0a));
      if (!endsAtLineBoundary) {
        const lastNewline = text.lastIndexOf('\n');
        text = lastNewline >= 0 ? text.slice(0, lastNewline) : '';
      }
    }
    return { text, truncated };
  } finally {
    await fh.close();
  }
}

function parseAntigravityTranscriptLine(
  rawLine: string,
  nextStepIndex: number,
  currentCwd: string | null,
): {
  entry?: AntigravityTranscriptEntry;
  detectedCwd: string | null;
  malformed: boolean;
} {
  const trimmed = rawLine.trim();
  if (!trimmed) return { detectedCwd: currentCwd, malformed: false };
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { detectedCwd: currentCwd, malformed: false };
    }
    obj = parsed as Record<string, unknown>;
  } catch {
    return { detectedCwd: currentCwd, malformed: true };
  }

  const type = nonblankString(obj.type);
  if (!type) return { detectedCwd: currentCwd, malformed: false };

  const rawToolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
  const toolCalls: Array<{ name: string; args: unknown }> = [];
  for (const tc of rawToolCalls) {
    if (!tc || typeof tc !== 'object' || Array.isArray(tc)) continue;
    const tcObj = tc as Record<string, unknown>;
    const name = nonblankString(tcObj.name);
    if (name) {
      toolCalls.push({ name, args: tcObj.args ?? {} });
    }
  }

  const rawContent = typeof obj.content === 'string' ? obj.content : null;
  let detectedCwd = currentCwd;
  if (!detectedCwd && toolCalls.length > 0) {
    for (const tc of toolCalls) {
      if (tc.args && typeof tc.args === 'object' && !Array.isArray(tc.args)) {
        const args = tc.args as Record<string, unknown>;
        const cwdArg = nonblankString(args.Cwd) ?? nonblankString(args.cwd);
        if (cwdArg) {
          detectedCwd = cwdArg;
          break;
        }
      }
    }
  }

  return {
    entry: {
      stepIndex: optionalInt(obj.step_index) ?? nextStepIndex,
      type,
      source: nonblankString(obj.source),
      status: nonblankString(obj.status),
      createdAtMs: parseTimestampMs(obj.created_at),
      model: nonblankString(obj.model),
      content: rawContent,
      thinking: nonblankString(obj.thinking),
      toolCalls,
      mediaCount: Array.isArray(obj.media) ? obj.media.length : 0,
      inputTokens: optionalInt(obj.input_tokens),
      cacheReadTokens: optionalInt(obj.cache_read_tokens),
      outputTokens: optionalInt(obj.output_tokens),
      exitCode:
        typeof obj.exit_code === 'number' && Number.isFinite(obj.exit_code)
          ? Math.trunc(obj.exit_code)
          : null,
      error: nonblankString(obj.error),
      errorCode:
        typeof obj.error_code === 'number' && Number.isFinite(obj.error_code)
          ? Math.trunc(obj.error_code)
          : null,
    },
    detectedCwd,
    malformed: false,
  };
}

function finalizeParsedTranscript(
  entries: AntigravityTranscriptEntry[],
  truncated: boolean,
  malformedCount: number,
  detectedCwd: string | null,
  options: {
    sessionId: string;
    surface?: AntigravitySurface;
    parentSession?: string | null;
    subagentRole?: string | null;
    maxBytes?: number;
  },
): AntigravityParsedSession | null {
  const warnings: string[] = [];
  if (truncated) {
    warnings.push(
      `Transcript exceeded ${Math.round((options.maxBytes ?? MAX_TRANSCRIPT_BYTES) / (1024 * 1024))} MiB cap; later entries were omitted.`,
    );
  }
  if (malformedCount > 0) {
    warnings.push(`Skipped ${malformedCount} malformed JSONL line(s) in Antigravity transcript.`);
  }
  if (entries.length === 0 && !truncated) return null;

  return {
    sessionId: options.sessionId,
    surface: options.surface ?? 'cli',
    cwd: detectedCwd,
    sessionName: options.subagentRole ? `[Subagent] ${options.subagentRole}` : null,
    parentSession: options.parentSession ?? null,
    subagentRole: options.subagentRole ?? null,
    entries,
    truncated,
    warnings,
  };
}

/**
 * Parse an Antigravity `transcript_full.jsonl` or `transcript.jsonl` file strictly read-only.
 */
export function readAntigravityTranscriptSession(
  filePath: string,
  options: {
    sessionId: string;
    surface?: AntigravitySurface;
    parentSession?: string | null;
    subagentRole?: string | null;
    cwd?: string | null;
    maxBytes?: number;
  },
): AntigravityParsedSession | null {
  if (!existsSync(filePath)) return null;
  let text: string;
  let truncated = false;
  try {
    const read = readBoundedFilePrefix(filePath, options.maxBytes ?? MAX_TRANSCRIPT_BYTES);
    text = read.text;
    truncated = read.truncated;
  } catch {
    return null;
  }

  const entries: AntigravityTranscriptEntry[] = [];
  let detectedCwd = options.cwd ?? null;
  let malformedCount = 0;

  for (const rawLine of text.split(/\r?\n/u)) {
    const step = parseAntigravityTranscriptLine(rawLine, entries.length, detectedCwd);
    detectedCwd = step.detectedCwd;
    if (step.malformed) malformedCount++;
    if (step.entry) entries.push(step.entry);
  }

  return finalizeParsedTranscript(entries, truncated, malformedCount, detectedCwd, options);
}

/**
 * Async variant of `readAntigravityTranscriptSession` used on the server event loop so reading
 * and parsing large transcripts yields regularly instead of stalling concurrent SSE traffic.
 */
export async function readAntigravityTranscriptSessionAsync(
  filePath: string,
  options: {
    sessionId: string;
    surface?: AntigravitySurface;
    parentSession?: string | null;
    subagentRole?: string | null;
    cwd?: string | null;
    maxBytes?: number;
  },
): Promise<AntigravityParsedSession | null> {
  let text: string;
  let truncated = false;
  try {
    const read = await readBoundedFilePrefixAsync(
      filePath,
      options.maxBytes ?? MAX_TRANSCRIPT_BYTES,
    );
    text = read.text;
    truncated = read.truncated;
  } catch {
    return null;
  }

  const entries: AntigravityTranscriptEntry[] = [];
  let detectedCwd = options.cwd ?? null;
  let malformedCount = 0;
  const lines = text.split(/\r?\n/u);
  const YIELD_EVERY_LINES = 256;

  for (let i = 0; i < lines.length; i++) {
    const step = parseAntigravityTranscriptLine(lines[i] ?? '', entries.length, detectedCwd);
    detectedCwd = step.detectedCwd;
    if (step.malformed) malformedCount++;
    if (step.entry) entries.push(step.entry);
    if ((i + 1) % YIELD_EVERY_LINES === 0) {
      await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
    }
  }

  return finalizeParsedTranscript(entries, truncated, malformedCount, detectedCwd, options);
}

function hashValue(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function antigravityTurnId(sourceId: string, seq: number, stepIndex: number): string {
  const hex = createHash('sha256')
    .update(`antigravity-history-turn:v1:${sourceId}:${seq}:${stepIndex}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Reconstruct canonical Context Loom turns from parsed Antigravity transcript entries.
 * Uses incremental per-message hashing (O(N)) and resets context on CHECKPOINT compaction
 * boundaries so multi-thousand-step transcripts stay fast and memory-bounded.
 */
export function reconstructAntigravitySession(
  parsed: AntigravityParsedSession,
  sourceId: string,
  root?: string | null,
): AntigravityReconstructedSession {
  const summaryScope = {
    antigravitySourceId: sourceId,
    ...(root ? { antigravityRoot: root } : {}),
  };
  const turns: CanonicalTurn[] = [];
  const historyWireMessages: Record<string, unknown>[] = [];
  const historyMessageHashes: string[] = [];
  const pendingToolCalls: Array<{ id: string; name: string }> = [];

  let firstUser: string | null = null;
  let lastModel: string | null = null;
  let lastProvider: string | null = null;
  let latestTimestampMs = 0;

  let sumInput = 0;
  let sumOutput = 0;
  let sumCacheRead = 0;
  let sumTotal = 0;
  let hasTurnUsage = false;
  let userTurnCounter = 0;
  let stepInTurn = 0;
  let pendingUserMessages: Array<Record<string, unknown>> = [];

  const pushMessage = (msg: Record<string, unknown>) => {
    historyWireMessages.push(msg);
    historyMessageHashes.push(hashValue(msg));
  };

  for (const entry of parsed.entries) {
    if (entry.createdAtMs > latestTimestampMs) latestTimestampMs = entry.createdAtMs;

    if (entry.type === 'USER_INPUT') {
      pendingToolCalls.length = 0;
      userTurnCounter++;
      stepInTurn = 0;
      const cleanText = entry.content ? extractAntigravityUserText(entry.content) : '';
      const displayText =
        cleanText || (entry.mediaCount > 0 ? `[${entry.mediaCount} attachment(s)]` : '');
      if (firstUser === null && displayText) {
        const title = titlePreview(displayText);
        if (title) firstUser = title;
      }
      if (displayText) {
        const userMessage: Record<string, unknown> = { role: 'user', content: displayText };
        pushMessage(userMessage);
        pendingUserMessages.push(userMessage);
      }
      continue;
    }

    if (entry.type === 'SYSTEM_MESSAGE') {
      const content = entry.content?.trim();
      if (content) {
        // Antigravity SYSTEM_MESSAGE entries are runtime notifications (e.g., background task
        // completions), not static system prompts. If one starts a context window with no prior
        // user turn, emit it as a user turn so following replies group into Round 1 instead of
        // spilling ungrouped above Round 1.
        pushMessage({
          role: historyWireMessages.length === 0 ? 'user' : 'system',
          content: truncateToolOutput(content),
        });
      }
      continue;
    }

    if (entry.type === 'GENERIC') {
      const matched = pendingToolCalls.shift();
      const rawOutput = entry.content ?? entry.error ?? '';
      const formatted =
        entry.error && entry.content && !entry.content.includes(entry.error)
          ? `${truncateToolOutput(entry.content)}\n[error] ${entry.error}`
          : truncateToolOutput(rawOutput);
      if (matched) {
        pushMessage({
          role: 'tool',
          tool_call_id: matched.id,
          name: matched.name,
          content: formatted,
        });
      } else if (formatted.trim()) {
        pushMessage({
          role: 'tool',
          tool_call_id: `ag_step_${entry.stepIndex}`,
          name: 'tool',
          content: formatted,
        });
      }
      continue;
    }

    if (entry.type === 'CHECKPOINT') {
      pendingToolCalls.length = 0;
      const usage = normalizeAntigravityUsage(entry);
      if (usage) {
        hasTurnUsage = true;
        const p = optionalInt(usage.prompt_tokens) ?? 0;
        const c = optionalInt(usage.completion_tokens) ?? 0;
        const cr = optionalInt(usage.cached_tokens) ?? 0;
        sumInput += p;
        sumOutput += c;
        sumCacheRead += cr;
        sumTotal += optionalInt(usage.total_tokens) ?? p + c;
      }

      const checkpointText = entry.content ? truncateToolOutput(entry.content.trim()) : '';
      if (usage || checkpointText) {
        const seq = turns.length + 1;
        const model = entry.model ?? lastModel;
        const provider = inferAntigravityProvider(model);
        const responseMessage: Record<string, unknown> = {
          role: 'assistant',
          content: checkpointText || '[Context compacted]',
        };
        const responseHash = hashValue(responseMessage);
        const requestMessages = [...historyWireMessages];
        const messageHashes = [...historyMessageHashes];
        const request: RequestBody = {
          ...(model ? { model } : {}),
          messages: requestMessages,
        };
        turns.push({
          id: antigravityTurnId(sourceId, seq, entry.stepIndex),
          agent: 'antigravity',
          sourceId,
          sessionId: parsed.sessionId,
          seq,
          turn: userTurnCounter > 0 ? userTurnCounter : seq,
          step: ++stepInTurn,
          createdAt: new Date(entry.createdAtMs || latestTimestampMs || Date.now()).toISOString(),
          contentHash: hashValue({ model, messageHashes, responseHash }),
          unitHashes: { messages: messageHashes, tools: [] },
          request,
          response: {
            messages: [responseMessage],
            model: model ?? null,
            responseId: null,
            usage,
            complete: true,
            parseError: false,
            upstreamError: null,
          },
          status: 'complete',
          summary: {
            source: 'antigravity-history',
            client: 'antigravity',
            ...summaryScope,
            purpose: 'compaction',
            responseId: null,
            responseModel: model ?? null,
            usage,
            provider,
            antigravitySurface: parsed.surface,
            ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
            ...(parsed.sessionName ? { sessionName: parsed.sessionName } : {}),
            ...(parsed.parentSession
              ? { parentSession: parsed.parentSession, origin: 'subagent' }
              : {}),
          },
        });
      }

      // Reset context window after compaction checkpoint. Emit the compaction summary as a user
      // turn (matching Antigravity's wire format and Pi's compactionSummary mapping) rather than a
      // system prompt, and preserve all unanswered USER_INPUT messages in order. The pending queue
      // survives consecutive checkpoints because history is reset first, so messages are emitted
      // once per reset window; PLANNER_RESPONSE and ERROR_MESSAGE clear it once answered.
      // This prevents post-checkpoint assistant/tool messages from rendering ungrouped before
      // Round 1 in the conversation view.
      historyWireMessages.length = 0;
      historyMessageHashes.length = 0;
      if (checkpointText) {
        pushMessage({ role: 'user', content: checkpointText });
      }
      for (const pendingMessage of pendingUserMessages) {
        pushMessage(pendingMessage);
      }
      if (pendingUserMessages.length === 0 && !checkpointText) {
        pushMessage({ role: 'user', content: '[Context compacted]' });
      }
      continue;
    }

    if (entry.type === 'ERROR_MESSAGE') {
      pendingUserMessages = [];
      const seq = turns.length + 1;
      const model = entry.model ?? lastModel;
      const provider = inferAntigravityProvider(model);
      const errMsg = entry.error ?? entry.content ?? 'Antigravity model error';
      const requestMessages = [...historyWireMessages];
      const messageHashes = [...historyMessageHashes];
      const request: RequestBody = {
        ...(model ? { model } : {}),
        messages: requestMessages,
      };
      turns.push({
        id: antigravityTurnId(sourceId, seq, entry.stepIndex),
        agent: 'antigravity',
        sourceId,
        sessionId: parsed.sessionId,
        seq,
        turn: userTurnCounter > 0 ? userTurnCounter : seq,
        step: ++stepInTurn,
        createdAt: new Date(entry.createdAtMs || latestTimestampMs || Date.now()).toISOString(),
        contentHash: hashValue({ model, messageHashes, errMsg }),
        unitHashes: { messages: messageHashes, tools: [] },
        request,
        response: {
          messages: [],
          model: model ?? null,
          responseId: null,
          usage: null,
          complete: false,
          parseError: false,
          upstreamError: errMsg,
        },
        status: 'error',
        summary: {
          source: 'antigravity-history',
          client: 'antigravity',
          ...summaryScope,
          responseId: null,
          responseModel: model ?? null,
          usage: null,
          provider,
          antigravitySurface: parsed.surface,
          ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
          ...(parsed.sessionName ? { sessionName: parsed.sessionName } : {}),
          ...(parsed.parentSession
            ? { parentSession: parsed.parentSession, origin: 'subagent' }
            : {}),
        },
      });
      continue;
    }

    if (entry.type !== 'PLANNER_RESPONSE') continue;

    pendingUserMessages = [];
    stepInTurn++;
    const seq = turns.length + 1;
    const model: string | null = entry.model ?? lastModel;
    const provider = inferAntigravityProvider(model);
    if (model) lastModel = model;
    lastProvider = provider;

    const wireToolCalls = entry.toolCalls.map((tc, idx) => {
      const callId = `ag_call_${entry.stepIndex}_${idx}`;
      pendingToolCalls.push({ id: callId, name: tc.name });
      return {
        id: callId,
        type: 'function',
        function: {
          name: tc.name,
          arguments: typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args ?? {}),
        },
      };
    });

    const responseMessage: Record<string, unknown> = {
      role: 'assistant',
      content: entry.content ?? '',
      ...(entry.thinking ? { reasoning_content: entry.thinking } : {}),
      ...(wireToolCalls.length > 0 ? { tool_calls: wireToolCalls } : {}),
    };
    const responseHash = hashValue(responseMessage);

    const requestMessages = [...historyWireMessages];
    const messageHashes = [...historyMessageHashes];
    const request: RequestBody = {
      ...(model ? { model } : {}),
      messages: requestMessages,
    };

    const usage = normalizeAntigravityUsage(entry);
    if (usage) {
      hasTurnUsage = true;
      const p = optionalInt(usage.prompt_tokens) ?? 0;
      const c = optionalInt(usage.completion_tokens) ?? 0;
      const cr = optionalInt(usage.cached_tokens) ?? 0;
      sumInput += p;
      sumOutput += c;
      sumCacheRead += cr;
      sumTotal += optionalInt(usage.total_tokens) ?? p + c;
    }

    const status: 'complete' | 'error' | 'interrupted' = entry.error
      ? 'error'
      : entry.status === 'CANCELED' || entry.status === 'CANCELLED'
        ? 'interrupted'
        : 'complete';

    turns.push({
      id: antigravityTurnId(sourceId, seq, entry.stepIndex),
      agent: 'antigravity',
      sourceId,
      sessionId: parsed.sessionId,
      seq,
      turn: userTurnCounter > 0 ? userTurnCounter : seq,
      step: stepInTurn,
      createdAt: new Date(entry.createdAtMs || latestTimestampMs || Date.now()).toISOString(),
      contentHash: hashValue({ model, messageHashes, responseHash }),
      unitHashes: { messages: messageHashes, tools: [] },
      request,
      response: {
        messages: [responseMessage],
        model: model ?? null,
        responseId: null,
        usage,
        complete: status === 'complete',
        parseError: false,
        upstreamError: entry.error ?? null,
      },
      status,
      summary: {
        source: 'antigravity-history',
        client: 'antigravity',
        ...summaryScope,
        responseId: null,
        responseModel: model ?? null,
        usage,
        provider,
        antigravitySurface: parsed.surface,
        ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
        ...(parsed.sessionName ? { sessionName: parsed.sessionName } : {}),
        ...(parsed.parentSession
          ? { parentSession: parsed.parentSession, origin: 'subagent' }
          : {}),
      },
    });

    pushMessage(responseMessage);
  }

  return {
    sessionId: parsed.sessionId,
    sessionName: parsed.sessionName,
    firstUser,
    cwd: parsed.cwd,
    origin: parsed.parentSession ? 'subagent' : null,
    parentSession: parsed.parentSession,
    lastModel,
    lastProvider,
    updatedAt: new Date(latestTimestampMs || Date.now()).toISOString(),
    replies: turns.length,
    inputTokens: hasTurnUsage ? sumInput : null,
    outputTokens: hasTurnUsage ? sumOutput : null,
    cacheReadTokens: hasTurnUsage ? sumCacheRead : null,
    cacheWriteTokens: null,
    totalTokens: hasTurnUsage ? sumTotal : null,
    turns,
    truncated: parsed.truncated,
    warnings: parsed.warnings,
  };
}
