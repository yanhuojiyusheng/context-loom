import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { AgentArtifact, AgentHistoryAdapter, CanonicalSession } from '../agent-history.ts';
import type { ArchivedLocalMeta } from '../agent-trash.ts';
import {
  discoverHermesSessionArtifacts,
  type HermesSessionArtifact,
  readHermesSqliteSession,
  reconstructHermesSession,
} from '../hermes-history.ts';

const execFileAsync = promisify(execFile);

const HERMES_CLI_TIMEOUT_MS = 30_000;
const HERMES_NOT_FOUND_RE = /^No session ['"].+['"]\./m;

export interface HermesCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type HermesCliRunner = (
  args: readonly string[],
  options: { hermesHome: string },
) => Promise<HermesCliResult>;

export interface HermesAdapterOptions {
  roots: readonly string[];
  cliRunner?: HermesCliRunner;
}

export function hermesSourceIdForArtifact(artifact: HermesSessionArtifact): string {
  const key = `sqlite\0${artifact.resolvedRoot}\0${artifact.sessionId}`;
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return `hermes_${digest}`;
}

async function resolveConfiguredHermesRoot(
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

async function defaultHermesCliRunner(
  args: readonly string[],
  options: { hermesHome: string },
): Promise<HermesCliResult> {
  try {
    const { stdout, stderr } = await execFileAsync('hermes', [...args], {
      env: { ...process.env, HERMES_HOME: options.hermesHome },
      timeout: HERMES_CLI_TIMEOUT_MS,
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
        'Hermes CLI ("hermes") was not found on PATH; install Hermes or add it to PATH before permanently deleting Hermes sessions.',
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

export function createHermesHistoryAdapter(options: HermesAdapterOptions): AgentHistoryAdapter {
  const roots = [...options.roots];
  const cliRunner = options.cliRunner ?? defaultHermesCliRunner;

  return {
    agent: 'hermes',
    sourceTag: 'hermes-history',
    roots,

    async discover(options) {
      const {
        artifacts: rawArtifacts,
        missingRoots,
        partialRoots,
      } = await discoverHermesSessionArtifacts(roots, options);
      const artifacts: AgentArtifact[] = rawArtifacts.map((raw) => ({
        agent: 'hermes',
        sourceId: hermesSourceIdForArtifact(raw),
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
      const parsed = readHermesSqliteSession(artifact.path, artifact.sessionId);
      if (!parsed) return null;
      const reconstructed = reconstructHermesSession(parsed, artifact.sourceId);
      return {
        agent: 'hermes',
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
        modelUsage: reconstructed.modelUsage,
        turns: reconstructed.turns,
        truncated: reconstructed.truncated,
        warnings: reconstructed.warnings,
      };
    },

    async archiveLocal(opts): Promise<ArchivedLocalMeta> {
      const matchedRoot = await resolveConfiguredHermesRoot(roots, opts.resolvedRoot);
      if (!matchedRoot) {
        throw new Error(
          'Hermes sync root is not configured or has changed; refusing to schedule Hermes session deletion',
        );
      }
      if (!opts.sessionId?.trim()) {
        throw new Error('Missing Hermes session ID; refusing to schedule Hermes session deletion');
      }
      // Never mutate Hermes's state.db directly on soft-delete: defer native CLI deletion until
      // permanent Trash purge or 7-day expiry so Trash restore remains instant and lossless.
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
      const matchedRoot = await resolveConfiguredHermesRoot(roots, opts.resolvedRoot);
      if (!matchedRoot) {
        throw new Error(
          'Original Hermes profile root is not configured or inaccessible; cannot delete Hermes session',
        );
      }
      const sessionId = opts.sessionId.trim();
      if (!sessionId) {
        throw new Error('Missing Hermes session ID; cannot delete Hermes session');
      }
      const result = await cliRunner(['sessions', 'delete', sessionId, '--yes'], {
        hermesHome: matchedRoot.resolvedRoot,
      });
      if (result.exitCode === 0) return;

      const output = `${result.stdout}\n${result.stderr}`.trim();
      if (HERMES_NOT_FOUND_RE.test(output)) {
        // Already deleted inside Hermes; treat as idempotent success so Loom Trash can clear.
        return;
      }
      const detail = output || `hermes sessions delete exited with code ${result.exitCode}`;
      throw new Error(`Failed to delete Hermes session '${sessionId}': ${detail}`);
    },
  };
}
