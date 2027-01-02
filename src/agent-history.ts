import type { KnownAgentId } from './agent-registry.ts';
import type { ArchivedLocalMeta } from './agent-trash.ts';
import type { RequestBody } from './storage-types.ts';

export function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export type AgentArtifactKind = 'file' | 'dir';

export interface AgentArtifact {
  readonly agent: KnownAgentId;
  /** Deterministic source ID (e.g. `dsh_<hash>`, `claude_<hash>`). */
  readonly sourceId: string;
  /** Storage backend label (e.g. 'jsonl', 'sqlite'). */
  readonly backend: string;
  /** Whether the local history artifact is a single file or a session directory. */
  readonly artifactKind: AgentArtifactKind;
  /** Configured root directory as supplied by the user/environment. */
  readonly root: string;
  /** Canonical realpath of the root directory. */
  readonly resolvedRoot: string;
  /** Primary file path on disk (used for stat/identity/parsing). */
  readonly path: string;
  /** Session directory on disk (`dirname(path)` for single-file sessions, or session dir for directory sessions). */
  readonly dir: string;
  /** Session ID when already known from filename/directory before parsing. */
  readonly sessionId?: string;
  /** Stable file identity `${dev}:${ino}` (or backend-specific composite). */
  readonly identity: string;
  readonly size: number;
  readonly mtimeMs: number;
  /** Adapter-specific metadata forwarded to `parse()`. */
  readonly meta?: Record<string, unknown>;
}

export interface CanonicalTurn {
  id: string;
  agent: KnownAgentId;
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
    /** Source tag identifying reconstructed local history, e.g. 'dsh-history', 'claude-code-history'. */
    source: string;
    client: KnownAgentId;
    responseId: string | null;
    responseModel: string | null;
    usage: Record<string, unknown> | null;
    provider?: string | null;
    [key: string]: unknown;
  };
}

export interface AgentSourceModelUsage {
  model: string;
  provider?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  calls?: number;
  updatedAt?: string | null;
}

export interface CanonicalSession {
  agent: KnownAgentId;
  sourceId: string;
  sessionId: string;
  backend: string;
  artifactKind: AgentArtifactKind;
  path: string;
  dir: string;
  root: string;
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
  updatedAt: string;
  replies: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  modelUsage?: AgentSourceModelUsage[] | null;
  turns: CanonicalTurn[];
  truncated: boolean;
  warnings: string[];
}

export interface AgentDiscoverOptions {
  /** When true, rethrow non-ENOENT discovery errors instead of recording partial roots. */
  strict?: boolean;
  /** Optional single session ID hint for targeted discovery (e.g. lifecycle hook sync). */
  sessionId?: string;
}

export interface AgentDiscoverResult {
  artifacts: AgentArtifact[];
  missingRoots: string[];
  partialRoots?: string[];
}

export interface AgentHistoryAdapter {
  readonly agent: KnownAgentId;
  /** Reconstructed turn summary.source tag, e.g. 'dsh-history'. */
  readonly sourceTag: string;
  readonly roots: readonly string[];
  /** Replace the adapter's configured discovery roots at runtime (e.g. cross-env sync toggles). */
  setRoots?(roots: readonly string[]): void;
  discover(options?: AgentDiscoverOptions): Promise<AgentDiscoverResult>;
  parse(artifact: AgentArtifact): Promise<CanonicalSession | null>;
  isSessionLocked?(targetPath: string, artifactKind: AgentArtifactKind): Promise<boolean>;
  archiveLocal?(options: {
    dataDir: string;
    resolvedRoot: string;
    targetPath: string;
    artifactKind: AgentArtifactKind;
    sessionId?: string;
    expectedFilePath?: string | null;
    expectedIdentity?: string | null;
  }): Promise<ArchivedLocalMeta>;
  restoreLocal?(options: {
    dataDir: string;
    resolvedRoot: string;
    targetPath: string;
    archive: ArchivedLocalMeta;
  }): Promise<{ configuredRoot: string; fileCount: number }>;
  removeArchive?(dataDir: string, archiveName: string): Promise<void>;
  /**
   * Perform deferred local deletion (e.g. via an agent's official CLI) when a trashed session
   * marked with `localFileArchived.kind === 'deferred'` is permanently purged or expires.
   */
  purgeLocal?(options: {
    sessionId: string;
    resolvedRoot: string;
    targetPath: string;
    archive: ArchivedLocalMeta;
  }): Promise<void>;
}

export function isReconstructedHistorySource(source: unknown): boolean {
  return typeof source === 'string' && source.endsWith('-history');
}
