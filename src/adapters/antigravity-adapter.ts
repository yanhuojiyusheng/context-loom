import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';
import type { AgentArtifact, AgentHistoryAdapter, CanonicalSession } from '../agent-history.ts';
import type { ArchivedLocalMeta } from '../agent-trash.ts';
import {
  type AntigravitySessionArtifact,
  type AntigravitySurface,
  discoverAntigravitySessionArtifacts,
  inferAntigravitySurface,
  normalizeBrainRoot,
  readAntigravityTranscriptSession,
  reconstructAntigravitySession,
} from '../antigravity-history.ts';

const execFileAsync = promisify(execFile);

const ANTIGRAVITY_CLI_TIMEOUT_MS = 30_000;
const ANTIGRAVITY_NOT_FOUND_RE =
  /conversation\s+"[^"]+"\s+not\s+found|\bnot\s+found\b|No saved conversations found/i;

export interface AntigravityCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type AntigravityCliRunner = (
  args: readonly string[],
  options: { brainRoot: string; surface: AntigravitySurface },
) => Promise<AntigravityCliResult>;

export interface AntigravityAdapterOptions {
  roots: readonly string[];
  /** Optional lookup providing exact workspace cwd captured by the Antigravity hook plugin. */
  cwdLookup?: (sessionId: string) => string | undefined;
  /** Optional CLI runner override for deferred Trash purge (primarily for tests). */
  cliRunner?: AntigravityCliRunner;
}

async function resolveConfiguredAntigravityRoot(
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

function inferHomeForAntigravityCliBrain(brainRoot: string): string | undefined {
  // Expected: <home>/.gemini/antigravity-cli/brain
  if (basename(brainRoot).toLowerCase() !== 'brain') return undefined;
  const surfaceDir = dirname(brainRoot);
  if (basename(surfaceDir).toLowerCase() !== 'antigravity-cli') return undefined;
  const geminiDir = dirname(surfaceDir);
  if (basename(geminiDir).toLowerCase() !== '.gemini') return undefined;
  return dirname(geminiDir);
}

async function defaultAntigravityCliRunner(
  args: readonly string[],
  options: { brainRoot: string; surface: AntigravitySurface },
): Promise<AntigravityCliResult> {
  const inferredHome = inferHomeForAntigravityCliBrain(options.brainRoot);
  const env: NodeJS.ProcessEnv = inferredHome
    ? { ...process.env, HOME: inferredHome, USERPROFILE: inferredHome }
    : { ...process.env };
  try {
    const { stdout, stderr } = await execFileAsync('agy', [...args], {
      env,
      timeout: ANTIGRAVITY_CLI_TIMEOUT_MS,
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
        'Antigravity CLI ("agy") was not found on PATH; install Antigravity CLI or add it to PATH before permanently deleting Antigravity sessions.',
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

export function antigravitySourceIdForArtifact(artifact: AntigravitySessionArtifact): string {
  const key = `antigravity\0${artifact.resolvedRoot}\0${artifact.sessionId}`;
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return `antigravity_${digest}`;
}

export function createAntigravityHistoryAdapter(
  options: AntigravityAdapterOptions,
): AgentHistoryAdapter {
  const configuredRoots = [...options.roots];
  const cwdLookup = options.cwdLookup;
  const cliRunner = options.cliRunner ?? defaultAntigravityCliRunner;
  const resolveRoots = (): string[] => [...new Set(configuredRoots.map(normalizeBrainRoot))];

  return {
    agent: 'antigravity',
    sourceTag: 'antigravity-history',
    get roots(): readonly string[] {
      return resolveRoots();
    },

    async discover(): Promise<{ artifacts: AgentArtifact[]; missingRoots: string[] }> {
      const { artifacts: rawArtifacts, missingRoots } = await discoverAntigravitySessionArtifacts(
        resolveRoots(),
      );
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

    async archiveLocal(opts): Promise<ArchivedLocalMeta> {
      const matchedRoot = await resolveConfiguredAntigravityRoot(resolveRoots(), opts.resolvedRoot);
      if (!matchedRoot) {
        throw new Error(
          'Antigravity brain root is not configured or has changed; refusing to schedule Antigravity session deletion',
        );
      }
      const sessionId = opts.sessionId?.trim();
      if (!sessionId || sessionId.startsWith('-')) {
        throw new Error(
          'Invalid or missing Antigravity session ID; refusing to schedule Antigravity session deletion',
        );
      }
      const surface = inferAntigravitySurface(matchedRoot.resolvedRoot);
      if (surface === 'app' || surface === 'ide') {
        throw new Error(
          `Official CLI deletion ("agy conversations clean") only supports Antigravity CLI sessions, not ${surface === 'app' ? 'Antigravity App' : 'Antigravity IDE'} sessions; delete them inside Antigravity or move to Loom Trash without deleting local files.`,
        );
      }
      // Never delete Antigravity brain/conversations files directly on soft-delete:
      // defer native `agy conversations clean --yes <id>` until permanent Trash purge or 7-day expiry.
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
      const matchedRoot = await resolveConfiguredAntigravityRoot(resolveRoots(), opts.resolvedRoot);
      if (!matchedRoot) {
        throw new Error(
          'Original Antigravity brain root is not configured or inaccessible; cannot delete Antigravity session',
        );
      }
      const sessionId = opts.sessionId.trim();
      if (!sessionId || sessionId.startsWith('-')) {
        throw new Error(
          'Invalid or missing Antigravity session ID; cannot delete Antigravity session',
        );
      }
      const surface = inferAntigravitySurface(matchedRoot.resolvedRoot);
      const result = await cliRunner(['conversations', 'clean', '--yes', sessionId], {
        brainRoot: matchedRoot.resolvedRoot,
        surface,
      });
      if (result.exitCode === 0) return;

      const output = `${result.stdout}\n${result.stderr}`.trim();
      if (ANTIGRAVITY_NOT_FOUND_RE.test(output)) {
        return;
      }
      const detail = output || `agy conversations clean exited with code ${result.exitCode}`;
      throw new Error(`Failed to delete Antigravity session '${sessionId}': ${detail}`);
    },
  };
}
