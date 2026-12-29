import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { AgentArtifact, AgentHistoryAdapter, CanonicalSession } from '../agent-history.ts';
import type { ArchivedLocalMeta } from '../agent-trash.ts';
import {
  discoverOpenCodeSessionArtifacts,
  type OpenCodeSchemaVersion,
  type OpenCodeSessionArtifact,
  readOpenCodeSqliteSession,
  reconstructOpenCodeSession,
} from '../opencode-history.ts';

const execFileAsync = promisify(execFile);

const OPENCODE_CLI_TIMEOUT_MS = 30_000;
const OPENCODE_NOT_FOUND_RE = /\bnot\s+found\b|Session\.NotFoundError|No session\b/i;

export interface OpenCodeCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type OpenCodeCliRunner = (
  args: readonly string[],
  options: { dbPath: string; dataDir: string },
) => Promise<OpenCodeCliResult>;

export interface OpenCodeAdapterOptions {
  roots: readonly string[];
  cliRunner?: OpenCodeCliRunner;
}

export function openCodeSourceIdForArtifact(artifact: OpenCodeSessionArtifact): string {
  const key = `sqlite\0${artifact.resolvedRoot}\0${artifact.dbName}\0${artifact.sessionId}`;
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return `opencode_${digest}`;
}

async function resolveConfiguredOpenCodeRoot(
  roots: readonly string[],
  expectedResolvedRoot: string,
): Promise<{ configuredRoot: string; resolvedRoot: string } | undefined> {
  const canonicalExpected =
    (await realpath(expectedResolvedRoot).catch(() => undefined)) ?? expectedResolvedRoot;
  for (const candidate of roots) {
    const actual = await realpath(candidate).catch(() => undefined);
    if (actual === canonicalExpected) {
      return { configuredRoot: candidate, resolvedRoot: actual };
    }
  }
  return undefined;
}

async function defaultOpenCodeCliRunner(
  args: readonly string[],
  options: { dbPath: string; dataDir: string },
): Promise<OpenCodeCliResult> {
  try {
    const { stdout, stderr } = await execFileAsync('opencode', [...args], {
      env: { ...process.env, OPENCODE_DB: options.dbPath },
      timeout: OPENCODE_CLI_TIMEOUT_MS,
      windowsHide: true,
    });
    return { exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & {
      code?: string | number;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
    };
    if (err.code === 'ENOENT') {
      throw new Error(
        'OpenCode CLI ("opencode") was not found on PATH; install OpenCode or add it to PATH before permanently deleting OpenCode sessions.',
      );
    }
    const exitCode = typeof err.code === 'number' ? err.code : 1;
    return {
      exitCode,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? err.message ?? ''),
    };
  }
}

export function createOpenCodeHistoryAdapter(options: OpenCodeAdapterOptions): AgentHistoryAdapter {
  const roots = [...options.roots];
  const cliRunner = options.cliRunner ?? defaultOpenCodeCliRunner;

  return {
    agent: 'opencode',
    sourceTag: 'opencode-history',
    roots,

    async discover(options) {
      const {
        artifacts: rawArtifacts,
        missingRoots,
        partialRoots,
      } = await discoverOpenCodeSessionArtifacts(roots, process.env, options);
      const artifacts: AgentArtifact[] = rawArtifacts.map((raw) => ({
        agent: 'opencode',
        sourceId: openCodeSourceIdForArtifact(raw),
        backend: 'sqlite',
        artifactKind: 'file',
        root: raw.root,
        resolvedRoot: raw.resolvedRoot,
        path: raw.path,
        dir: raw.dir,
        sessionId: raw.sessionId,
        identity: raw.identity,
        size: raw.size,
        mtimeMs: raw.mtimeMs,
      }));
      return { artifacts, missingRoots, ...(partialRoots ? { partialRoots } : {}) };
    },

    async parse(artifact: AgentArtifact): Promise<CanonicalSession | null> {
      if (!artifact.sessionId) return null;
      const preferredSchema: OpenCodeSchemaVersion | undefined = artifact.identity.startsWith('v1:')
        ? 'v1'
        : artifact.identity.startsWith('v2:')
          ? 'v2'
          : undefined;
      const parsed = readOpenCodeSqliteSession(artifact.path, artifact.sessionId, preferredSchema);
      if (!parsed) return null;
      const reconstructed = reconstructOpenCodeSession(parsed, artifact.sourceId);
      return {
        agent: 'opencode',
        sourceId: artifact.sourceId,
        sessionId: reconstructed.sessionId,
        backend: artifact.backend,
        artifactKind: artifact.artifactKind,
        path: artifact.path,
        dir: artifact.dir,
        root: artifact.resolvedRoot,
        identity: artifact.identity,
        size: artifact.size,
        mtimeMs: artifact.mtimeMs,
        cwd: reconstructed.cwd,
        sessionName: reconstructed.sessionName,
        firstUser: reconstructed.firstUser,
        origin: reconstructed.origin,
        parentSession: reconstructed.parentSession,
        lastModel: reconstructed.lastModel,
        lastProvider: reconstructed.lastProvider,
        updatedAt: reconstructed.updatedAt,
        replies: reconstructed.replies,
        inputTokens: reconstructed.inputTokens,
        outputTokens: reconstructed.outputTokens,
        cacheReadTokens: reconstructed.cacheReadTokens,
        cacheWriteTokens: reconstructed.cacheWriteTokens,
        totalTokens: reconstructed.totalTokens,
        turns: reconstructed.turns,
        truncated: reconstructed.truncated,
        warnings: reconstructed.warnings,
      };
    },

    async archiveLocal(opts): Promise<ArchivedLocalMeta> {
      const matchedRoot = await resolveConfiguredOpenCodeRoot(roots, opts.resolvedRoot);
      if (!matchedRoot) {
        throw new Error(
          'OpenCode sync root is not configured or has changed; refusing to schedule OpenCode session deletion',
        );
      }
      if (!opts.sessionId?.trim()) {
        throw new Error(
          'Missing OpenCode session ID; refusing to schedule OpenCode session deletion',
        );
      }
      // Never mutate OpenCode's opencode.db directly on soft-delete: defer native CLI deletion
      // until permanent Trash purge or 7-day expiry so Trash restore remains instant and lossless.
      return {
        kind: 'deferred',
        archiveName: '',
        sha256: '',
        fileCount: 0,
        originalBytes: 0,
        compressedBytes: 0,
      };
    },

    async purgeLocal(opts): Promise<void> {
      if (opts.archive.kind !== 'deferred') return;
      const matchedRoot = await resolveConfiguredOpenCodeRoot(roots, opts.resolvedRoot);
      if (!matchedRoot) {
        throw new Error(
          'Original OpenCode data root is not configured or inaccessible; cannot delete OpenCode session',
        );
      }
      const sessionId = opts.sessionId.trim();
      if (!sessionId) {
        throw new Error('Missing OpenCode session ID; cannot delete OpenCode session');
      }
      const result = await cliRunner(['session', 'delete', sessionId, '--standalone'], {
        dbPath: opts.targetPath,
        dataDir: matchedRoot.resolvedRoot,
      });
      if (result.exitCode === 0) return;

      const output = `${result.stdout}\n${result.stderr}`.trim();
      if (OPENCODE_NOT_FOUND_RE.test(output)) {
        // Already deleted inside OpenCode; treat as idempotent success so Loom Trash can clear.
        return;
      }
      const detail = output || `opencode session delete exited with code ${result.exitCode}`;
      throw new Error(`Failed to delete OpenCode session '${sessionId}': ${detail}`);
    },
  };
}
