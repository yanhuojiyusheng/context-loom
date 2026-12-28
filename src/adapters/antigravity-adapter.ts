import { createHash } from 'node:crypto';
import type { AgentArtifact, AgentHistoryAdapter, CanonicalSession } from '../agent-history.ts';
import {
  type AntigravitySessionArtifact,
  type AntigravitySurface,
  discoverAntigravitySessionArtifacts,
  inferAntigravitySurface,
  readAntigravityTranscriptSession,
  reconstructAntigravitySession,
} from '../antigravity-history.ts';

export interface AntigravityAdapterOptions {
  roots: readonly string[];
  /** Optional lookup providing exact workspace cwd captured by the Antigravity hook plugin. */
  cwdLookup?: (sessionId: string) => string | undefined;
}

export function antigravitySourceIdForArtifact(artifact: AntigravitySessionArtifact): string {
  const key = `antigravity\0${artifact.resolvedRoot}\0${artifact.sessionId}`;
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return `antigravity_${digest}`;
}

export function createAntigravityHistoryAdapter(
  options: AntigravityAdapterOptions,
): AgentHistoryAdapter {
  const roots = [...options.roots];
  const cwdLookup = options.cwdLookup;

  return {
    agent: 'antigravity',
    sourceTag: 'antigravity-history',
    roots,

    async discover(): Promise<{ artifacts: AgentArtifact[]; missingRoots: string[] }> {
      const { artifacts: rawArtifacts, missingRoots } =
        await discoverAntigravitySessionArtifacts(roots);
      const artifacts: AgentArtifact[] = rawArtifacts.map((raw) => {
        const hookCwd = cwdLookup?.(raw.sessionId);
        const effectiveCwd = hookCwd ?? raw.workspacePath;
        // Include resolved cwd in identity when a hook supplies it after initial sync so
        // workspace filtering updates automatically without waiting for a new transcript write.
        const identity = effectiveCwd
          ? `${raw.identity}:cwd=${createHash('sha256').update(effectiveCwd).digest('hex').slice(0, 8)}`
          : raw.identity;
        return {
          agent: 'antigravity',
          sourceId: antigravitySourceIdForArtifact(raw),
          backend: 'jsonl',
          artifactKind: 'file',
          root: raw.root,
          resolvedRoot: raw.resolvedRoot,
          path: raw.path,
          dir: raw.dir,
          sessionId: raw.sessionId,
          identity,
          size: raw.size,
          mtimeMs: raw.mtimeMs,
          meta: {
            surface: raw.surface,
            ...(raw.parentSession ? { parentSession: raw.parentSession } : {}),
            ...(raw.subagentRole ? { subagentRole: raw.subagentRole } : {}),
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          },
        };
      });
      return { artifacts, missingRoots };
    },

    async parse(artifact: AgentArtifact): Promise<CanonicalSession | null> {
      if (!artifact.sessionId) return null;
      const surface =
        typeof artifact.meta?.surface === 'string'
          ? (artifact.meta.surface as AntigravitySurface)
          : inferAntigravitySurface(artifact.resolvedRoot);
      const parentSession =
        typeof artifact.meta?.parentSession === 'string' ? artifact.meta.parentSession : null;
      const subagentRole =
        typeof artifact.meta?.subagentRole === 'string' ? artifact.meta.subagentRole : null;
      const cwd =
        cwdLookup?.(artifact.sessionId) ??
        (typeof artifact.meta?.cwd === 'string' ? artifact.meta.cwd : null);

      const parsed = readAntigravityTranscriptSession(artifact.path, {
        sessionId: artifact.sessionId,
        surface,
        parentSession,
        subagentRole,
        cwd,
      });
      if (!parsed) return null;

      const reconstructed = reconstructAntigravitySession(parsed, artifact.sourceId);
      return {
        agent: 'antigravity',
        sourceId: artifact.sourceId,
        sessionId: reconstructed.sessionId,
        backend: 'jsonl',
        artifactKind: 'file',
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
  };
}
