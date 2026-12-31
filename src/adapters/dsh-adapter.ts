import { createHash } from 'node:crypto';
import type {
  AgentArtifact,
  AgentArtifactKind,
  AgentHistoryAdapter,
  CanonicalSession,
} from '../agent-history.ts';
import type { ArchivedLocalMeta } from '../agent-trash.ts';
import {
  DEFAULT_DSH_MAX_FILE_BYTES,
  type DshParsedSession,
  type DshSessionArtifact,
  discoverDshSessionArtifacts,
  readDshJsonlFile,
  readDshSqliteSession,
  reconstructDshSession,
} from '../dsh-history.ts';
import {
  archiveAndRemoveDshSessionDir,
  isDshSessionLocked,
  removeArchivedDshSessionDir,
  restoreArchivedDshSessionDir,
} from '../dsh-trash.ts';

export interface DshAdapterOptions {
  roots: readonly string[];
  maxFileBytes?: number;
}

export function dshSourceIdForArtifact(artifact: DshSessionArtifact): string {
  const key =
    artifact.backend === 'sqlite'
      ? `sqlite\0${artifact.resolvedRoot}\0${artifact.sessionId ?? ''}`
      : `jsonl\0${artifact.resolvedRoot}\0${artifact.dir}`;
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return `dsh_${digest}`;
}

export function createDshHistoryAdapter(options: DshAdapterOptions): AgentHistoryAdapter {
  const roots = [...options.roots];
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_DSH_MAX_FILE_BYTES;

  return {
    agent: 'dsh',
    sourceTag: 'dsh-history',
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
      } = await discoverDshSessionArtifacts(roots, options);
      const artifacts: AgentArtifact[] = rawArtifacts.map((raw) => ({
        agent: 'dsh',
        sourceId: dshSourceIdForArtifact(raw),
        backend: raw.backend,
        artifactKind: raw.backend === 'jsonl' ? 'dir' : 'file',
        root: raw.root,
        resolvedRoot: raw.resolvedRoot,
        path: raw.path,
        dir: raw.dir,
        ...(raw.sessionId !== undefined ? { sessionId: raw.sessionId } : {}),
        identity: raw.identity,
        size: raw.size,
        mtimeMs: raw.mtimeMs,
        meta: {
          compression: raw.compression ?? 'zstd',
          ...(raw.version !== undefined ? { version: raw.version } : {}),
        },
      }));
      return { artifacts, missingRoots, ...(partialRoots ? { partialRoots } : {}) };
    },

    async parse(artifact: AgentArtifact): Promise<CanonicalSession | null> {
      let parsed: DshParsedSession;
      let identity = artifact.identity;
      let size = artifact.size;
      let mtimeMs = artifact.mtimeMs;

      if (artifact.backend === 'sqlite') {
        if (!artifact.sessionId) return null;
        parsed = readDshSqliteSession(artifact.path, artifact.sessionId);
      } else {
        const compression = artifact.meta?.compression === 'none' ? 'none' : 'zstd';
        const loaded = await readDshJsonlFile(artifact.path, compression, maxFileBytes);
        parsed = loaded.parsed;
        identity = loaded.identity;
        size = loaded.size;
        mtimeMs = loaded.mtimeMs;
      }

      const reconstructed = reconstructDshSession(parsed, artifact.sourceId);
      return {
        agent: 'dsh',
        sourceId: artifact.sourceId,
        sessionId: reconstructed.sessionId,
        backend: artifact.backend,
        artifactKind: artifact.artifactKind,
        path: artifact.path,
        dir: artifact.dir,
        root: artifact.resolvedRoot,
        identity,
        size,
        mtimeMs,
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
        turns: reconstructed.turns.map((turn) => ({
          ...turn,
          agent: 'dsh',
        })),
        truncated: reconstructed.truncated,
        warnings: reconstructed.warnings,
      };
    },

    async isSessionLocked(targetPath: string, artifactKind: AgentArtifactKind): Promise<boolean> {
      if (artifactKind !== 'dir') return false;
      return isDshSessionLocked(targetPath);
    },

    async archiveLocal(opts): Promise<ArchivedLocalMeta> {
      if (opts.artifactKind !== 'dir') {
        throw new Error('DSH SQLite sessions are read-only and cannot be archived directly');
      }
      const meta = await archiveAndRemoveDshSessionDir({
        dataDir: opts.dataDir,
        roots,
        resolvedRoot: opts.resolvedRoot,
        sessionDir: opts.targetPath,
        expectedFilePath: opts.expectedFilePath ?? null,
        expectedIdentity: opts.expectedIdentity ?? null,
      });
      return { kind: 'dir', ...meta };
    },

    async restoreLocal(opts): Promise<{ configuredRoot: string; fileCount: number }> {
      return restoreArchivedDshSessionDir({
        dataDir: opts.dataDir,
        roots,
        resolvedRoot: opts.resolvedRoot,
        sessionDir: opts.targetPath,
        archive: opts.archive,
      });
    },

    async removeArchive(dataDir: string, archiveName: string): Promise<void> {
      await removeArchivedDshSessionDir(dataDir, archiveName);
    },
  };
}
