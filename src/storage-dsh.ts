import type { DatabaseSync } from 'node:sqlite';
import type { DshRequestImport, DshSessionBackend } from './dsh-history.ts';
import {
  type AgentSourceRow,
  type AgentSyncFailure,
  type AgentSyncState,
  allowCleanedAgentSession,
  getAgentSyncState,
  importAgentRequests,
  listAgentSources,
  markAgentSourcesMissing,
  setAgentSyncState,
  upsertAgentSource,
} from './storage-agents.ts';
import type { StorageRequestContext } from './storage-requests.ts';

export interface DshSourceRow {
  id: string;
  sessionId: string;
  path: string;
  dir: string;
  root: string;
  backend: DshSessionBackend;
  identity: string;
  size: number;
  mtimeMs: number;
  status: 'available' | 'missing' | 'cleaned';
  cwd: string | null;
  sessionName: string | null;
  firstUser: string | null;
  origin: string | null;
  parentSession: string | null;
  lastModel: string | null;
  lastProvider: string | null;
  updatedAt: string | null;
  replies: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  truncated: boolean;
  warnings: string[];
}

export type DshSyncFailure = AgentSyncFailure;
export type DshSyncState = AgentSyncState;

export interface UpsertDshSourceInput {
  id: string;
  sessionId: string;
  path: string;
  dir: string;
  root: string;
  backend: DshSessionBackend;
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
  updatedAt: string | null;
  replies: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  truncated: boolean;
  warnings: string[];
}

function toDshSourceRow(row: AgentSourceRow): DshSourceRow {
  const backend: DshSessionBackend = row.backend === 'sqlite' ? 'sqlite' : 'jsonl';
  return {
    id: row.id,
    sessionId: row.sessionId,
    path: row.path,
    dir: row.dir,
    root: row.root,
    backend,
    identity: row.identity,
    size: row.size,
    mtimeMs: row.mtimeMs,
    status: row.status,
    cwd: row.cwd,
    sessionName: row.sessionName,
    firstUser: row.firstUser,
    origin: row.origin,
    parentSession: row.parentSession,
    lastModel: row.lastModel,
    lastProvider: row.lastProvider,
    updatedAt: row.updatedAt,
    replies: row.replies,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    totalTokens: row.totalTokens,
    truncated: row.truncated,
    warnings: row.warnings,
  };
}

export function listDshSources(
  db: DatabaseSync,
  options: { includeCleaned?: boolean; sessionIds?: readonly string[] } = {},
): DshSourceRow[] {
  return listAgentSources(db, {
    agent: 'dsh',
    ...(options.includeCleaned !== undefined ? { includeCleaned: options.includeCleaned } : {}),
    ...(options.sessionIds !== undefined ? { sessionIds: options.sessionIds } : {}),
  }).map(toDshSourceRow);
}

export function getDshSyncState(db: DatabaseSync): DshSyncState {
  return getAgentSyncState(db, 'dsh');
}

export function setDshSyncState(
  db: DatabaseSync,
  state: DshSyncState,
  transaction: <T>(fn: () => T) => T,
): void {
  setAgentSyncState(db, 'dsh', state, transaction);
}

export function allowCleanedDshSession(ctx: StorageRequestContext, sessionId: string): void {
  allowCleanedAgentSession(ctx, 'dsh', sessionId);
}

export function upsertDshSource(
  ctx: StorageRequestContext,
  input: UpsertDshSourceInput,
): 'ready' | 'skipped-cleaned' {
  return upsertAgentSource(ctx, {
    ...input,
    agent: 'dsh',
    artifactKind: input.backend === 'jsonl' ? 'dir' : 'file',
  });
}

export function importDshRequests(
  ctx: StorageRequestContext,
  inputs: readonly DshRequestImport[],
): Array<'imported' | 'unchanged' | 'captured'> {
  return importAgentRequests(
    ctx,
    inputs.map((turn) => ({ ...turn, agent: 'dsh' })),
  ).map((outcome) => (outcome === 'reconciled' ? 'captured' : outcome));
}

export function markDshSourcesMissing(
  ctx: StorageRequestContext,
  seenSourceIds: readonly string[],
  scannedRoots: readonly string[],
): number {
  return markAgentSourcesMissing(ctx, 'dsh', seenSourceIds, scannedRoots);
}
