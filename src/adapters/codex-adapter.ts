import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { AgentArtifact, AgentHistoryAdapter, CanonicalSession } from '../agent-history.ts';
import type { ArchivedLocalMeta } from '../agent-trash.ts';
import {
  type CodexSessionArtifact,
  discoverCodexSessionArtifacts,
  readCodexRolloutSession,
  readCodexSqliteSession,
  readCodexStateMetaMap,
  reconstructCodexSession,
} from '../codex-history.ts';

const execFileAsync = promisify(execFile);

const CODEX_CLI_TIMEOUT_MS = 30_000;
const CODEX_NOT_FOUND_RE = /No active or archived session found matching|\bnot\s+found\b/i;

export interface CodexCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CodexCliRunner = (
  args: readonly string[],
  options: { codexHome: string },
) => Promise<CodexCliResult>;

export interface CodexAdapterOptions {
  roots: readonly string[];
  cliRunner?: CodexCliRunner;
}

export function codexSourceIdForArtifact(artifact: CodexSessionArtifact): string {
  const key = `${artifact.backend}\0${artifact.resolvedRoot}\0${artifact.sessionId}`;
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return `codex_${digest}`;
}

async function resolveConfiguredCodexRoot(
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

async function defaultCodexCliRunner(
  args: readonly string[],
  options: { codexHome: string },
): Promise<CodexCliResult> {
  try {
    const { stdout, stderr } = await execFileAsync('codex', [...args], {
      env: { ...process.env, CODEX_HOME: options.codexHome },
      timeout: CODEX_CLI_TIMEOUT_MS,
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
        'Codex CLI ("codex") was not found on PATH; install Codex CLI or add it to PATH before permanently deleting Codex sessions.',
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

export function createCodexHistoryAdapter(options: CodexAdapterOptions): AgentHistoryAdapter {
  const roots = [...options.roots];
  const cliRunner = options.cliRunner ?? defaultCodexCliRunner;

  return {
    agent: 'codex',
    sourceTag: 'codex-history',
    roots,
    setRoots(nextRoots: readonly string[]) {
      const deduped = [...new Set(nextRoots)];
      roots.splice(0, roots.length, ...deduped);
    },

    async discover(options) {
      const {
        artifacts: rawArtifacts,
        missingRoots,
        partialRoots,
      } = await discoverCodexSessionArtifacts(roots, options);
      const artifacts: AgentArtifact[] = rawArtifacts.map((raw) => ({
        agent: 'codex',
        sourceId: codexSourceIdForArtifact(raw),
        backend: raw.backend,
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
      const stateMeta = readCodexStateMetaMap(artifact.resolvedRoot).get(artifact.sessionId);
      const parsed =
        artifact.backend === 'sqlite'
          ? readCodexSqliteSession(artifact.path, artifact.sessionId, stateMeta)
          : readCodexRolloutSession(artifact.path, artifact.sessionId, stateMeta);
      if (!parsed) return null;
      const reconstructed = reconstructCodexSession(parsed, artifact.sourceId);
      return {
        agent: 'codex',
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
      const matchedRoot = await resolveConfiguredCodexRoot(roots, opts.resolvedRoot);
      if (!matchedRoot) {
        throw new Error(
          'Codex sync root is not configured or has changed; refusing to schedule Codex session deletion',
        );
      }
      if (!opts.sessionId?.trim()) {
        throw new Error('Missing Codex session ID; refusing to schedule Codex session deletion');
      }
      // Never delete rollout files directly on soft-delete: Codex indexes rollouts in
      // state_5.sqlite, so deleting files manually causes "failed to resolve rollout path".
      // Defer deletion until permanent Trash purge or 7-day expiry via `codex delete --force`.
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
      const matchedRoot = await resolveConfiguredCodexRoot(roots, opts.resolvedRoot);
      if (!matchedRoot) {
        throw new Error(
          'Original Codex home root is not configured or inaccessible; cannot delete Codex session',
        );
      }
      const sessionId = opts.sessionId.trim();
      if (!sessionId) {
        throw new Error('Missing Codex session ID; cannot delete Codex session');
      }
      const result = await cliRunner(['delete', '--force', sessionId], {
        codexHome: matchedRoot.resolvedRoot,
      });
      if (result.exitCode === 0) return;

      const output = `${result.stdout}\n${result.stderr}`.trim();
      if (CODEX_NOT_FOUND_RE.test(output)) {
        return;
      }
      const detail = output || `codex delete exited with code ${result.exitCode}`;
      throw new Error(`Failed to delete Codex session '${sessionId}': ${detail}`);
    },
  };
}
