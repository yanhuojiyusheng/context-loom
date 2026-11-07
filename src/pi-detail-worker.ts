import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { piHistoryTools, piSystemContent, projectPiBranch } from './pi-history.ts';
import { object } from './protocol.ts';
import type { Storage } from './storage.ts';
import { inferPiUserTokenDeltas } from './token-delta.ts';
import { requestTokens } from './tokens.ts';

export type PiDetailJob = {
  rows: ReturnType<Storage['listPiEntries']>;
  source: Record<string, unknown>;
  header: Record<string, unknown> | undefined;
  leaf: string | null;
  compact: boolean;
};

export function buildPiDetail(job: PiDetailJob) {
  const { rows, source, header, leaf, compact } = job;
  const legacy = header && (header.version === undefined || header.version === 1);
  const migrateHooks = legacy || header?.version === 2;
  const entries = rows.map((row, index) => {
    const raw = row.raw as Record<string, unknown>;
    const data = { ...raw };
    const message = object(raw.message);
    if (migrateHooks && raw.type === 'message' && message?.role === 'hookMessage')
      data.message = { ...message, role: 'custom' };
    if (legacy && raw.type === 'compaction' && typeof raw.firstKeptEntryIndex === 'number')
      data.firstKeptEntryId = rows[raw.firstKeptEntryIndex - 1]?.id;
    return { ...row, line: index + 2, raw, data };
  });
  if (leaf !== null && !entries.some((entry) => entry.id === leaf)) return null;
  const parents = new Set(entries.map((entry) => entry.parentId));
  const leaves = entries.filter((entry) => !parents.has(entry.id)).map((entry) => entry.id);
  const projection = projectPiBranch(entries, leaf ?? undefined);
  const pathIndexes = new Map(projection.path.map((entry, index) => [entry.id, index]));
  const wireProjection = compact
    ? {
        path: projection.path.map(({ data, ...entry }) => ({
          ...entry,
          ...(data.message !== entry.raw.message ||
          data.firstKeptEntryId !== entry.raw.firstKeptEntryId
            ? { data }
            : {}),
        })),
        projectedEntries: projection.projectedEntries.map(({ sourceEntry, messages }) => ({
          sourceIndex: pathIndexes.get(sourceEntry.id),
          messages: messages.map((message) =>
            message === sourceEntry.data.message ? null : message,
          ),
        })),
        diagnostics: projection.diagnostics,
      }
    : projection;
  let backend: string | null = null;
  const prepared = projection.messages.map((message) => {
    const item = object(message) ?? {};
    const role = typeof item.role === 'string' ? item.role : 'unknown';
    if (role === 'assistant' && (item.stopReason === 'error' || item.stopReason === 'aborted'))
      return { role, content: [] };
    if (role === 'assistant') {
      const model =
        typeof item.responseModel === 'string' && item.responseModel
          ? item.responseModel
          : item.model;
      if (typeof model === 'string' && model) backend = model;
    }
    const content =
      role === 'system'
        ? piSystemContent(item)
        : role === 'branchSummary' || role === 'compactionSummary'
          ? item.summary
          : item.content;
    return { role, content };
  });
  return {
    source,
    leaves,
    projection: wireProjection,
    ...(compact ? { compact: true } : {}),
    tools: piHistoryTools(projection.messages),
    inferredUserTokens: inferPiUserTokenDeltas(projection.projectedEntries),
    tokens: requestTokens(
      { messages: prepared, tools: piHistoryTools(projection.messages) },
      backend,
    ),
  };
}

if (!isMainThread) {
  try {
    const result = buildPiDetail(workerData as PiDetailJob);
    const bytes = new TextEncoder().encode(JSON.stringify(result ?? { error: 'Branch not found' }));
    parentPort?.postMessage({ status: result ? 200 : 404, bytes }, [bytes.buffer]);
  } catch (error) {
    parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
}
