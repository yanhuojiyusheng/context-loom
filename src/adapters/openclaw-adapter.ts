import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';
import type { AgentArtifact, AgentHistoryAdapter, CanonicalSession } from '../agent-history.ts';
import type { ArchivedLocalMeta } from '../agent-trash.ts';
import {
  discoverOpenClawSessionArtifacts,
  lookupOpenClawSessionStoreMeta,
  type OpenClawSessionArtifact,
  readOpenClawJsonlSession,
  readOpenClawSessionsMetaMap,
  readOpenClawSqliteSession,
  reconstructOpenClawSession,
} from '../openclaw-history.ts';

const execFileAsync = promisify(execFile);

const OPENCLAW_CLI_TIMEOUT_MS = 30_000;
const OPENCLAW_NOT_FOUND_RE = /\bnot_found\b|\bnot\s+found\b|No session\b/i;

export interface OpenClawCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type OpenClawCliRunner = (
  args: readonly string[],
  options: { stateDir: string },
) => Promise<OpenClawCliResult>;

export interface OpenClawAdapterOptions {
  roots: readonly string[];
  cliRunner?: OpenClawCliRunner;
}

export function openClawSourceIdForArtifact(artifact: OpenClawSessionArtifact): string {
  const key = `${artifact.backend}\0${artifact.resolvedRoot}\0${artifact.agentId}\0${artifact.sessionId}`;
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return `openclaw_${digest}`;
}

async function resolveConfiguredOpenClawRoot(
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

function inferAgentIdFromPath(targetPath: string): string | undefined {
  // Expected: <stateRoot>/agents/<agentId>/sessions/<sessionId>.jsonl
  //       or: <stateRoot>/agents/<agentId>/agent/openclaw-agent.sqlite
  const parent = dirname(targetPath);
  const parentName = basename(parent);
  if (parentName === 'sessions' || parentName === 'agent') {
    const agentDir = dirname(parent);
    if (basename(dirname(agentDir)) === 'agents') {
      return basename(agentDir);
    }
  }
  return undefined;
}

async function defaultOpenClawCliRunner(
  args: readonly string[],
  options: { stateDir: string },
): Promise<OpenClawCliResult> {
  try {
    const { stdout, stderr } = await execFileAsync('openclaw', [...args], {
      env: { ...process.env, OPENCLAW_STATE_DIR: options.stateDir },
      timeout: OPENCLAW_CLI_TIMEOUT_MS,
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
        'OpenClaw CLI ("openclaw") was not found on PATH; install OpenClaw or add it to PATH before permanently deleting OpenClaw sessions.',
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

export function createOpenClawHistoryAdapter(options: OpenClawAdapterOptions): AgentHistoryAdapter {
  const roots = [...options.roots];
  const cliRunner = options.cliRunner ?? defaultOpenClawCliRunner;

  return {
    agent: 'openclaw',
    sourceTag: 'openclaw-history',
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
      } = await discoverOpenClawSessionArtifacts(roots, options);
      const artifacts: AgentArtifact[] = rawArtifacts.map((raw) => ({
        agent: 'openclaw',
        sourceId: openClawSourceIdForArtifact(raw),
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
        meta: {
          agentId: raw.agentId,
          ...(raw.sessionKey ? { sessionKey: raw.sessionKey } : {}),
        },
      }));
      return { artifacts, missingRoots, ...(partialRoots ? { partialRoots } : {}) };
    },

    async parse(artifact: AgentArtifact): Promise<CanonicalSession | null> {
      if (!artifact.sessionId) return null;
      const agentId =
        (typeof artifact.meta?.agentId === 'string' && artifact.meta.agentId) ||
        inferAgentIdFromPath(artifact.path) ||
        'main';
      const storeMeta =
        readOpenClawSessionsMetaMap(artifact.resolvedRoot, agentId).get(artifact.sessionId) ?? null;
      if (storeMeta?.incognito) return null;

      const parsed =
        artifact.backend === 'sqlite'
          ? readOpenClawSqliteSession(artifact.path, agentId, artifact.sessionId, storeMeta)
          : readOpenClawJsonlSession(artifact.path, agentId, artifact.sessionId, storeMeta);
      if (!parsed) return null;

      const reconstructed = reconstructOpenClawSession(parsed, artifact.sourceId);
      return {
        agent: 'openclaw',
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
      const matchedRoot = await resolveConfiguredOpenClawRoot(roots, opts.resolvedRoot);
      if (!matchedRoot) {
        throw new Error(
          'OpenClaw state root is not configured or has changed; refusing to schedule OpenClaw session deletion',
        );
      }
      if (!opts.sessionId?.trim()) {
        throw new Error(
          'Missing OpenClaw session ID; refusing to schedule OpenClaw session deletion',
        );
      }
      // Never mutate OpenClaw's sessions.json / JSONL / SQLite directly on soft-delete:
      // defer native `openclaw sessions delete` until permanent Trash purge or 7-day expiry.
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
      const matchedRoot = await resolveConfiguredOpenClawRoot(roots, opts.resolvedRoot);
      if (!matchedRoot) {
        throw new Error(
          'Original OpenClaw state root is not configured or inaccessible; cannot delete OpenClaw session',
        );
      }
      const sessionId = opts.sessionId.trim();
      if (!sessionId) {
        throw new Error('Missing OpenClaw session ID; cannot delete OpenClaw session');
      }

      const inferredAgent = inferAgentIdFromPath(opts.targetPath);
      const storeMeta = lookupOpenClawSessionStoreMeta(
        matchedRoot.resolvedRoot,
        sessionId,
        inferredAgent,
      );
      if (!storeMeta) {
        // Session no longer exists in OpenClaw's sessions.json; treat as already deleted.
        return;
      }

      const args = [
        'sessions',
        'delete',
        storeMeta.sessionKey,
        '--agent',
        storeMeta.agentId,
        '--yes',
        '--json',
      ];
      const result = await cliRunner(args, { stateDir: matchedRoot.resolvedRoot });
      if (result.exitCode === 0) return;

      const output = `${result.stdout}\n${result.stderr}`.trim();
      if (OPENCLAW_NOT_FOUND_RE.test(output)) {
        return;
      }
      const detail = output || `openclaw sessions delete exited with code ${result.exitCode}`;
      throw new Error(
        `Failed to delete OpenClaw session '${storeMeta.sessionKey}' (${sessionId}): ${detail}`,
      );
    },
  };
}
