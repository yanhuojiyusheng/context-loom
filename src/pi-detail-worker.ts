import { isMainThread, parentPort } from 'node:worker_threads';
import { type PiRecord, piHistoryTools, piSystemContent, projectPiBranch } from './pi-history.ts';
import { piHistoryThinking } from './pi-thinking.ts';
import { decodeResponse, object } from './protocol.ts';
import type { Storage } from './storage.ts';
import { inferPiUserTokenDeltas, inferUserTokenDelta } from './token-delta.ts';
import { backendOf, requestTokens } from './tokens.ts';

export type PiDetailJob = {
  rows: ReturnType<Storage['listPiEntries']>;
  source: Record<string, unknown>;
  header: Record<string, unknown> | undefined;
  leaf: string | null;
  compact: boolean;
};

/** Only the fields token estimation reads, so the clone stays small. */
export type RecordFacts = {
  sessionId?: string | null;
  request?: unknown;
  forwardedRequest?: unknown;
  response?: unknown;
};
export type RecordDetailJob = {
  record: RecordFacts;
  previous: RecordFacts | undefined;
  // 补显示的思考（消息下标 → 文本）：请求里没有，这里单独估算它的 token。
  backfilled?: ReadonlyMap<number, string> | undefined;
};

export type RecordDetailResult = {
  tokens: ReturnType<typeof requestTokens>;
  inferredUserTokens: ReturnType<typeof inferUserTokenDelta>;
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

/** Token estimates for one captured request, computed away from the HTTP thread. */
export function buildRecordDetail(job: RecordDetailJob): RecordDetailResult {
  const record = job.record as Record<string, unknown>;
  return {
    tokens: requestTokens(
      record.forwardedRequest ?? record.request,
      backendOf(record),
      job.backfilled,
    ),
    inferredUserTokens: job.previous ? inferUserTokenDelta(job.previous, job.record) : undefined,
  };
}

export type DetailWorkerMessage =
  | { id: number; kind: 'pi'; job: PiDetailJob }
  | { id: number; kind: 'thinking'; rows: PiDetailJob['rows']; branchId: string | null }
  | ({ id: number; kind: 'record' } & RecordDetailJob)
  | { id: number; kind: 'current'; request: unknown; backend: string | null }
  | { id: number; kind: 'decode'; raw: string; streaming: boolean };

if (!isMainThread && parentPort) {
  const port = parentPort;
  port.on('message', (message: DetailWorkerMessage) => {
    try {
      if (message.kind === 'decode') {
        port.postMessage({
          id: message.id,
          response: decodeResponse(message.raw, message.streaming),
        });
        return;
      }
      if (message.kind === 'current') {
        const tokens = requestTokens(message.request, message.backend);
        port.postMessage({
          id: message.id,
          current: { tokens, bytes: Buffer.byteLength(JSON.stringify(tokens)) },
        });
        return;
      }
      if (message.kind === 'thinking') {
        const entries = message.rows.map((row, index) => {
          const raw = (row.raw ?? {}) as PiRecord;
          return { ...row, raw, data: raw, line: index + 2 };
        });
        const selected = projectPiBranch(entries, message.branchId ?? undefined);
        const projection =
          !selected.path.length && message.branchId ? projectPiBranch(entries) : selected;
        port.postMessage({ id: message.id, thinking: piHistoryThinking(projection.messages) });
        return;
      }
      if (message.kind === 'record') {
        port.postMessage({ id: message.id, record: buildRecordDetail(message) });
        return;
      }
      const result = buildPiDetail(message.job);
      const bytes = new TextEncoder().encode(
        JSON.stringify(result ?? { error: 'Branch not found' }),
      );
      port.postMessage({ id: message.id, status: result ? 200 : 404, bytes }, [bytes.buffer]);
    } catch (error) {
      port.postMessage({
        id: message.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
