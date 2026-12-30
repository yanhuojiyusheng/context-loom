import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AgentSyncManager } from './agent-sync.ts';
import type { AsyncStorage } from './async-storage.ts';
import { normalizePiModelPrices } from './cost.ts';
import {
  type DetailService,
  isDetailBusyError,
  isDetailCancelled,
  type PiDetailResult,
} from './detail-service.ts';
import type { DiagnosticLog } from './diagnostic-log.ts';
import type { DshSync } from './dsh-sync.ts';
import { PiCurrentBroker } from './pi-current.ts';
import { compactPiCurrentRequest, piCurrentPathValue } from './pi-current-compact.ts';
import { piCurrentMessageOrigins, piCurrentRequest } from './pi-current-context.ts';
import { PiCurrentFiles } from './pi-current-files.ts';
import { piCurrentMaxBytes } from './pi-current-limits.ts';
import type { PiPayloadStore } from './pi-payload.ts';
import {
  type PiReplayRecord,
  piRequestJournalMaxBytes,
  validPiRequestId,
} from './pi-request-journal.ts';
import type { PiSync } from './pi-sync.ts';
import { object, requestContext } from './protocol.ts';
import { checkReadDeadline, waitForRead } from './read-deadline.ts';
import {
  destroyReqAfterRes,
  drainAndReject,
  errorReason,
  isRetryableReadError,
  json,
  LIMIT,
  type RequestBodyReader,
} from './server-http.ts';
import type { PiEntryRow } from './storage.ts';
import {
  isPiEntryBodyMissingError,
  isPiRevisionMismatch,
  PiRevisionMismatchError,
} from './storage-errors.ts';

export type CleanupActivity = {
  session: string;
  state: Int32Array<SharedArrayBuffer>;
};

export type PiRoutesDeps = {
  storage: AsyncStorage;
  sync: PiSync;
  dshSync?: DshSync;
  agentSync?: AgentSyncManager;
  details: DetailService;
  payloads: PiPayloadStore;
  log: DiagnosticLog;
  roots: string[];
  piUploadMaxBytes: number;
  piMaxFileBytes?: number;
  piCurrentNow?: () => number;
  requestBodyTimeoutMs: number;
  readRequestBody: RequestBodyReader;
  sendJson: (res: ServerResponse, status: number, value: unknown) => Promise<void>;
  warnError: (message: string, error: unknown) => void;
  replayRecord: (record: PiReplayRecord) => Promise<boolean>;
  sessionRequests: Map<string, number>;
  onModelPricesChanged?: () => void;
  setCleanupActivity: (activity: CleanupActivity | undefined) => void;
  isShuttingDown: () => boolean;
  isPiMutation: () => boolean;
  setPiMutation: (active: boolean) => void;
  isSyncStarted: () => boolean;
};

export function createPiRoutes(deps: PiRoutesDeps) {
  const {
    storage,
    sync,
    dshSync,
    agentSync,
    details,
    payloads,
    log,
    roots,
    piUploadMaxBytes,
    piMaxFileBytes,
    piCurrentNow,
    requestBodyTimeoutMs,
    readRequestBody,
    sendJson,
    warnError,
    replayRecord,
    sessionRequests,
    onModelPricesChanged,
    setCleanupActivity,
    isShuttingDown,
    isPiMutation,
    setPiMutation,
    isSyncStarted,
  } = deps;

  const piCurrent = new PiCurrentBroker(piCurrentNow ? { now: piCurrentNow } : undefined);
  const piCurrentFiles = new PiCurrentFiles(roots, {
    ...(piMaxFileBytes !== undefined ? { maxFileBytes: piMaxFileBytes } : {}),
  });
  let piUploadBytes = 0;

  const readCurrentRequest = async (
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<
    | { messages: Record<string, unknown>[]; modelCandidates: string[]; modelApi: string | null }
    | undefined
  > => {
    const fileView = await piCurrentFiles.view(sessionId, undefined, false, signal);
    const snapshot = fileView?.snapshot ?? piCurrent.cachedSnapshot(sessionId)?.snapshot;
    if (!snapshot) return undefined;
    const req = piCurrentRequest(snapshot);
    const modelCandidates: string[] = [];
    const pushModel = (value: unknown) => {
      if (typeof value === 'string' && value.trim() && !modelCandidates.includes(value.trim())) {
        modelCandidates.push(value.trim());
      }
    };
    for (let i = snapshot.messages.length - 1; i >= 0; i--) {
      const msg = object(snapshot.messages[i]);
      if (msg.role !== 'assistant') continue;
      if (typeof msg.responseModel === 'string' && msg.responseModel.trim()) {
        pushModel(msg.responseModel);
        break;
      }
    }
    if (snapshot.model?.id) {
      if (snapshot.model.provider) pushModel(`${snapshot.model.provider}/${snapshot.model.id}`);
      pushModel(snapshot.model.id);
    }
    for (let i = snapshot.messages.length - 1; i >= 0; i--) {
      const msg = object(snapshot.messages[i]);
      if (msg.role !== 'assistant') continue;
      if (typeof msg.model === 'string' && msg.model.trim()) {
        if (typeof msg.provider === 'string' && msg.provider.trim()) {
          pushModel(`${msg.provider.trim()}/${msg.model.trim()}`);
        }
        pushModel(msg.model);
        break;
      }
    }
    return {
      messages: Array.isArray(req.messages) ? req.messages.map((m) => object(m)) : [],
      modelCandidates,
      modelApi: snapshot.model?.api ?? null,
    };
  };

  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> => {
    if (!path.startsWith('/api/pi/')) return false;
    const wait = <T>(promise: Promise<T>): Promise<T> =>
      signal ? waitForRead(promise, signal) : promise;

    if (path === '/api/pi/current' && req.method === 'GET') {
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.once('close', cancel);
      try {
        const session = query.get('session') ?? '';
        const since = query.get('since') ?? undefined;
        const fileView = await piCurrentFiles.view(
          session,
          since,
          query.get('refresh') === '1',
          signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
        );
        signal?.throwIfAborted();
        controller.signal.throwIfAborted();
        const instance = query.get('instance') || undefined;
        const view =
          fileView ?? piCurrent.view(session, instance, since, query.get('refresh') === '1');
        if (view.snapshot) {
          // The compact view drops only inline image payloads; token accounting keeps the same
          // part paths and exact dimensions, so the worker never receives the large snapshot.
          const compact = query.get('compact') === '1';
          const compacted = compact ? compactPiCurrentRequest(view.snapshot) : undefined;
          const request = compacted?.request ?? piCurrentRequest(view.snapshot);
          const origins = piCurrentMessageOrigins(view.snapshot);
          const estimate = details.currentTokens(
            `pi-current:${session}:${view.instanceId ?? 'file'}:${view.snapshotId}`,
            request,
            view.snapshot.model?.id ?? null,
            session,
          );
          res.once('close', estimate.cancel);
          try {
            const tokens = await wait(estimate.promise);
            if (res.destroyed) return true;
            await sendJson(res, 200, {
              ...view,
              tokens,
              snapshot: {
                ...view.snapshot,
                contextFormat: 'request',
                ...(Object.keys(origins).length ? { messageOrigins: origins } : {}),
                messages: request.messages,
                tools: request.tools,
                ...(compacted ? { omitted: compacted.omitted } : {}),
              },
            });
          } finally {
            res.off('close', estimate.cancel);
            estimate.cancel();
          }
        } else await sendJson(res, 200, view);
      } catch (error) {
        if (controller.signal.aborted || res.destroyed || isDetailCancelled(error)) return true;
        if (isDetailBusyError(error)) {
          json(res, 503, {
            error: 'Current context token estimation is busy; please retry',
            retry: true,
          });
          return true;
        }
        if (isRetryableReadError(error)) {
          json(res, 503, { error: errorReason(error), retry: true });
          return true;
        }
        const message = errorReason(error);
        if (message.includes('Invalid')) json(res, 400, { error: message });
        else
          await sendJson(res, 200, {
            state: 'error',
            sessionId: query.get('session'),
            instances: [],
            error: message,
          });
      } finally {
        res.off('close', cancel);
      }
      return true;
    }

    if (path === '/api/pi/current/content' && req.method === 'GET') {
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.once('close', cancel);
      try {
        const session = query.get('session') ?? '';
        const snapshotId = query.get('snapshot') ?? '';
        const ref = query.get('path') ?? '';
        if (!session || !snapshotId || !ref) {
          json(res, 400, { error: 'Invalid Pi current content request' });
          return true;
        }
        const fileView = await piCurrentFiles.view(
          session,
          undefined,
          false,
          signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
        );
        const fileSnapshot =
          fileView?.snapshot && fileView.snapshotId
            ? { snapshotId: fileView.snapshotId, snapshot: fileView.snapshot }
            : undefined;
        const cached =
          fileSnapshot ??
          piCurrent.cachedSnapshot(session, query.get('instance') ?? undefined, { current: false });
        if (!cached) {
          json(res, 404, {
            error: 'Pi Current context is no longer available; refresh and try again',
          });
          return true;
        }
        if (cached.snapshotId !== snapshotId) {
          json(res, 409, {
            error: 'Pi Current context has been updated; refresh and try again',
            snapshotId: cached.snapshotId,
          });
          return true;
        }
        const value = piCurrentPathValue(piCurrentRequest(cached.snapshot), ref);
        if (value === undefined) {
          json(res, 404, { error: 'Pi Current context has no such content' });
          return true;
        }
        await sendJson(res, 200, { snapshotId, value });
      } catch (error) {
        if (controller.signal.aborted || res.destroyed || isDetailCancelled(error)) return true;
        if (isRetryableReadError(error)) {
          json(res, 503, { error: errorReason(error), retry: true });
          return true;
        }
        const message = errorReason(error);
        if (message.includes('Invalid')) json(res, 400, { error: message });
        else json(res, 404, { error: message });
      } finally {
        res.off('close', cancel);
      }
      return true;
    }

    if (
      req.method === 'POST' &&
      (path === '/api/pi/current/poll' ||
        path === '/api/pi/current/publish' ||
        path === '/api/pi/replay')
    ) {
      const poll = path === '/api/pi/current/poll';
      const replay = path === '/api/pi/replay';
      const limit = poll ? 64 * 1024 : replay ? piRequestJournalMaxBytes : piCurrentMaxBytes;
      const oversized = `Pi upload exceeds ${limit} bytes`;
      const declared =
        req.headers['content-length'] === undefined
          ? undefined
          : Number(req.headers['content-length']);
      const rejectUpload = (status: number, error: string) => {
        res.setHeader('connection', 'close');
        if (status === 503) res.setHeader('retry-after', '1');
        json(res, status, { error });
      };
      if (declared !== undefined && declared > limit) {
        await drainAndReject(req, res, 413, oversized);
        return true;
      }
      let reserved = declared ?? 0;
      if (reserved > piUploadMaxBytes - piUploadBytes) {
        await drainAndReject(req, res, 503, 'Pi upload budget exhausted; please retry');
        return true;
      }
      piUploadBytes += reserved;
      try {
        let body: Buffer | undefined;
        const chunks: Buffer[] = [];
        let bytes = 0;
        let bodyTimedOut = false;
        const bodyTimer = setTimeout(() => {
          bodyTimedOut = true;
          destroyReqAfterRes(req, res);
          rejectUpload(408, 'Pi upload body timed out');
        }, requestBodyTimeoutMs);
        try {
          for await (const chunk of req.iterator({ destroyOnReturn: false })) {
            if (bodyTimedOut) return true;
            if (chunk.length > limit - bytes) {
              chunks.length = 0;
              body = undefined;
              await drainAndReject(req, res, 413, oversized);
              return true;
            }
            if (declared !== undefined) {
              body ??= Buffer.allocUnsafe(declared);
              chunk.copy(body, bytes);
            } else {
              if (chunk.length > piUploadMaxBytes - piUploadBytes) {
                chunks.length = 0;
                await drainAndReject(req, res, 503, 'Pi upload budget exhausted; please retry');
                return true;
              }
              piUploadBytes += chunk.length;
              reserved += chunk.length;
              chunks.push(chunk);
            }
            bytes += chunk.length;
          }
        } catch (error) {
          if (bodyTimedOut || req.aborted) return true;
          throw error;
        } finally {
          clearTimeout(bodyTimer);
        }
        if (bodyTimedOut) return true;
        let value: unknown;
        try {
          const buffered = body?.subarray(0, bytes) ?? Buffer.concat(chunks, bytes);
          chunks.length = 0;
          value = JSON.parse(buffered.toString('utf8'));
        } catch (error) {
          json(res, 400, { error: replay ? 'Invalid Pi replay record' : errorReason(error) });
          return true;
        }
        if (!replay) {
          try {
            if (poll) json(res, 200, piCurrent.poll(value));
            else {
              piCurrent.publish(value);
              json(res, 200, { ok: true });
            }
          } catch (error) {
            const message = errorReason(error);
            json(res, message.includes('exceeds') ? 413 : 400, { error: message });
          }
          return true;
        }
        try {
          const parsed = object(value);
          if (
            !validPiRequestId(parsed.id) ||
            typeof parsed.sessionId !== 'string' ||
            !parsed.sessionId ||
            (parsed.request !== undefined &&
              !Array.isArray(requestContext(object(parsed.request)).messages)) ||
            (parsed.assistant !== undefined && object(parsed.assistant).role !== 'assistant')
          )
            throw new Error();
        } catch {
          json(res, 400, { error: 'Invalid Pi replay record' });
          return true;
        }
        const persisted = await replayRecord(value as PiReplayRecord);
        json(res, 200, { persisted });
      } finally {
        piUploadBytes -= reserved;
      }
      return true;
    }

    // 原始副本在模型请求之前上传，支持按确切调用 ID 关联。
    if (path === '/api/pi/payload' && req.method === 'POST') {
      const rawBody = await readRequestBody(req, res, LIMIT, 'Request exceeds 32 MiB', true);
      if (!rawBody) return true;
      const text = rawBody.toString('utf8');
      let parsed: Record<string, unknown>;
      try {
        parsed = object(JSON.parse(text));
        if (!parsed.payload || typeof parsed.payload !== 'object' || Array.isArray(parsed.payload))
          throw new Error();
        if (typeof parsed.sessionId !== 'string' || !parsed.sessionId) throw new Error();
        if (parsed.piRequestId !== undefined && !validPiRequestId(parsed.piRequestId))
          throw new Error();
      } catch {
        json(res, 400, { error: 'Expected { sessionId, payload, piRequestId? }' });
        return true;
      }
      const requestId = validPiRequestId(parsed.piRequestId) ? parsed.piRequestId : undefined;
      const sanitized = JSON.stringify({
        sessionId: parsed.sessionId,
        payload: parsed.payload,
        ...(requestId ? { piRequestId: requestId } : {}),
      });
      try {
        const key = await payloads.put(parsed.sessionId, sanitized, requestId);
        json(res, 200, { key });
      } catch (error) {
        log.writeDiagnostic({
          event: 'write_failed',
          stage: 'pi_payload',
          reason: 'payload_store_failed',
          error,
        });
        throw error;
      }
      return true;
    }

    if (path.startsWith('/api/pi/payload/') && req.method === 'GET') {
      const key = path.slice('/api/pi/payload/'.length);
      const text = await payloads.read(key, signal);
      if (text === undefined) {
        json(res, 404, { error: 'Payload not found' });
        return true;
      }
      let payload: unknown;
      try {
        payload = object(JSON.parse(text)).payload;
      } catch {
        json(res, 500, { error: 'Payload is not valid JSON' });
        return true;
      }
      await sendJson(res, 200, payload);
      return true;
    }

    if (path === '/api/pi/sync') {
      if (req.method === 'GET') {
        const piState = (await sync.status()) ?? {
          phase: 'idle',
          completed: 0,
          failed: 0,
          error: null,
        };
        const dshState = agentSync ? agentSync.statusFor('dsh') : dshSync?.status();
        json(res, 200, {
          ...piState,
          ...(dshState ? { dsh: dshState } : {}),
          ...(agentSync ? { agents: agentSync.status().agents } : {}),
        });
        return true;
      }
      if (req.method === 'POST') {
        const rawBody = await readRequestBody(req, res, 4096, 'Request too large');
        if (!rawBody) return true;
        // Decode only after every byte arrived: chunk boundaries can fall inside a multi-byte
        // character, and decoding chunk by chunk would corrupt the retry target's path.
        const body = rawBody.toString('utf8');
        let mode: unknown;
        let target: { root: string; path?: string } | undefined;
        try {
          const parsed = object(JSON.parse(body));
          mode = parsed.mode;
          if (parsed.root !== undefined || parsed.path !== undefined) {
            if (
              mode !== 'failed' ||
              typeof parsed.root !== 'string' ||
              !parsed.root ||
              (parsed.path !== undefined && (typeof parsed.path !== 'string' || !parsed.path))
            )
              throw new Error('Invalid target');
            target = {
              root: parsed.root,
              ...(typeof parsed.path === 'string' ? { path: parsed.path } : {}),
            };
          }
        } catch {
          json(res, 400, { error: 'Invalid sync mode or target' });
          return true;
        }
        if (mode !== 'all' && mode !== 'failed') {
          json(res, 400, { error: 'Invalid sync mode' });
          return true;
        }
        if (target) {
          const requested = target;
          const known = (await storage.getPiSyncState())?.failures?.some(
            (failure) => failure.root === requested.root && failure.path === requested.path,
          );
          if (!known) {
            json(res, 400, { error: 'Unknown failed sync source' });
            return true;
          }
        }
        if (isPiMutation()) {
          json(res, 409, { error: 'Session operation in progress' });
          return true;
        }
        if (isShuttingDown()) {
          json(res, 503, { error: 'Context Loom is stopping', retry: true });
          return true;
        }
        void sync.scan(mode, target).catch((error) => warnError('Pi sync failed', error));
        if (agentSync && !target) {
          const agentStatus = agentSync.status().agents;
          const anyFailed = Object.values(agentStatus).some((item) => item.failed > 0);
          if (mode === 'all' || anyFailed) {
            void agentSync
              .scan({ force: mode === 'all' })
              .catch((error) => warnError('Agent history sync failed', error));
          }
        } else if (dshSync && !target && (mode === 'all' || dshSync.status().failed > 0)) {
          void dshSync
            .scan({ force: mode === 'all' })
            .catch((error) => warnError('DSH sync failed', error));
        }
        json(res, 202, { accepted: true });
        return true;
      }
    }

    if (path === '/api/pi/model-prices' && req.method === 'POST') {
      const rawBody = await readRequestBody(
        req,
        res,
        2 * 1024 * 1024,
        'Model price catalog too large',
      );
      if (!rawBody) return true;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody.toString('utf8'));
      } catch {
        json(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      const body = object(parsed);
      if (!Array.isArray(body.models)) {
        json(res, 400, { error: 'Expected models array' });
        return true;
      }
      const catalog = normalizePiModelPrices(body.models);
      if (!catalog) {
        json(res, 200, { ok: true, changed: false, revision: null, models: 0 });
        return true;
      }
      if (isShuttingDown()) {
        json(res, 503, { error: 'Context Loom is stopping', retry: true });
        return true;
      }
      const saved = await storage.setPiModelPrices(catalog);
      if (saved.changed) onModelPricesChanged?.();
      const modelCount = Object.values(catalog.providers).reduce(
        (sum, models) => sum + Object.keys(models).length,
        0,
      );
      json(res, 200, {
        ok: true,
        changed: saved.changed,
        revision: saved.revision,
        models: modelCount,
      });
      return true;
    }

    if (path === '/api/pi/sessions' && req.method === 'GET') {
      const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
      if (params.has('after') || params.has('session')) {
        // 筛选、游标、冲突与隐藏基线都在 SQLite 侧完成：详情页每两秒轮询一次，不能再把
        // 全库来源引用和全部隐藏记录搬到应用层过滤。
        const { rows, next } = await storage.piSourcePage(
          params.get('after') ?? undefined,
          params.has('session') ? (params.get('session') ?? '') : undefined,
        );
        // 只把这一页的 ID 取整行，标题和用量仍由一次批量查询补上。
        const ids = rows.map((row) => row.id);
        const byId = new Map(
          (ids.length ? await storage.listPiSources(ids) : []).map((source) => [
            String(source.id),
            source,
          ]),
        );
        const sources = rows.flatMap((row) => {
          const source = byId.get(row.id);
          return source && source.status !== 'cleaned' ? [{ ...source, ...row }] : [];
        });
        await sendJson(res, 200, { sources, next });
        return true;
      }
      const sources = (await storage.listPiSources()).filter(
        (source) => source.status !== 'cleaned',
      );
      const hidden = await storage.listHiddenPiSessions();
      const hiddenBySession = new Map(hidden.map((item) => [String(item.sessionId), item]));
      const peersBySession = new Map<string, number>();
      for (const source of sources) {
        const sessionId = String(source.sessionId);
        peersBySession.set(sessionId, (peersBySession.get(sessionId) ?? 0) + 1);
      }
      await sendJson(
        res,
        200,
        sources.map((source) => {
          const sessionId = String(source.sessionId);
          const hiddenItem = hiddenBySession.get(sessionId);
          const peers = peersBySession.get(sessionId) ?? 0;
          return {
            ...source,
            hidden: peers === 1 && hiddenItem !== undefined,
            hiddenBaselineEstablished:
              hiddenItem !== undefined && hiddenItem.baselineOffset !== null,
            conflict: peers > 1,
          };
        }),
      );
      return true;
    }

    if (path.startsWith('/api/pi/sessions/')) {
      const parts = path.slice('/api/pi/sessions/'.length).split('/');
      let id: string;
      try {
        id = decodeURIComponent(parts[0] ?? '');
        if (!id || id.includes('/') || id.includes('\\')) throw new Error();
      } catch {
        json(res, 400, { error: 'Invalid source ID' });
        return true;
      }
      // Existence and the stored version are read without the source listing or any entry
      // body, so a warm cache answers a detail request without touching history.
      const source = await storage.getPiSourceRef(id);
      if (!source || source.status === 'cleaned') {
        json(res, 404, { error: 'Source not found' });
        return true;
      }
      if (req.method === 'GET' && parts.length === 2 && parts[1] === 'preview') {
        await sendJson(res, 200, { entries: await storage.listPiEntryPreview(id) });
        return true;
      }
      if (req.method === 'GET' && parts.length === 1) {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const leaf = params.get('leaf');
        const compact = params.has('compact');
        // The key names the exact stored version (generation, entry count, last offset), so an
        // appended or switched generation can never be answered from an older projection.
        const expectedRevision = await storage.piHistoryRevision(id);
        const key = [id, expectedRevision, leaf ?? '', compact ? 'compact' : 'full'].join('|');
        const detail = details.piDetail(key, async () => {
          const [fullSource] = await storage.listPiSources(id);
          if (!fullSource || fullSource.status === 'cleaned') return null;
          const header = (await storage.listPiGenerations(id)).find((item) => item.active)
            ?.checkpoint?.header;
          // Pages are read under one revision so an append or generation switch during the
          // read is reported instead of splicing two versions together. Every page still ends
          // up in one array: the response itself is not truncated, only its read is paged.
          const rows: PiEntryRow[] = [];
          let after = -1;
          for (;;) {
            const batch = await storage.listPiEntriesBatch(
              id,
              after,
              32,
              1024 * 1024,
              expectedRevision,
            );
            rows.push(...batch.rows);
            if (batch.done) break;
            if (batch.nextAfter <= after)
              throw new Error('Pi history paging did not advance; please retry');
            after = batch.nextAfter;
          }
          // The last page completed before this check, so a change after it is not covered by
          // the per-page revision guard; the loader refuses to hand back a mixed projection.
          const finalRevision = await storage.piHistoryRevision(id);
          if (finalRevision !== expectedRevision)
            throw new PiRevisionMismatchError(expectedRevision, finalRevision);
          return { rows, source: fullSource, header, leaf, compact };
        });
        // A browser that aborted while the projection is still queued frees its slot.
        res.once('close', detail.cancel);
        let result: PiDetailResult;
        try {
          result = await wait(detail.promise);
        } catch (error) {
          // The browser went away (or the projection was dropped because nobody waits for it):
          // nothing to answer, and not a storage failure.
          if (res.destroyed || isDetailCancelled(error)) return true;
          if (isDetailBusyError(error)) {
            json(res, 503, { error: (error as Error).message, retry: true });
            return true;
          }
          // History moved under the reader (an append or generation switch). Nothing was
          // cached; the browser can simply ask again for the new version.
          if (isPiRevisionMismatch(error)) {
            json(res, 409, { error: (error as Error).message, retry: true });
            return true;
          }
          // A stored entry lost its body: say the history is incomplete rather than answering
          // with a shorter one that would look complete.
          if (isPiEntryBodyMissingError(error)) {
            json(res, 500, { error: (error as Error).message });
            return true;
          }
          throw error;
        } finally {
          res.off('close', detail.cancel);
          detail.cancel();
        }
        checkReadDeadline();
        res.writeHead(result.status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(result.bytes);
        return true;
      }
      if (
        req.method === 'POST' &&
        parts.length === 2 &&
        ['hide', 'restore', 'delete-missing'].includes(parts[1] ?? '')
      ) {
        // 会话操作仍读完整来源行：它比对 identity/path，不能拿精简引用替代。
        const [fullSource] = await storage.listPiSources(id);
        if (!fullSource || fullSource.status === 'cleaned') {
          json(res, 404, { error: 'Source not found' });
          return true;
        }
        const deleting = parts[1] === 'delete-missing';
        if (deleting) {
          const rawBody = await readRequestBody(req, res, 4096, 'Request too large');
          if (!rawBody) return true;
          const body = rawBody.toString('utf8');
          let confirmed = false;
          try {
            confirmed = JSON.parse(body).confirm === true;
          } catch {}
          if (!confirmed) {
            json(res, 409, { error: 'Explicit cleanup confirmation is required' });
            return true;
          }
        }
        if (isPiMutation()) {
          json(res, 409, { error: 'Session operation in progress' });
          return true;
        }
        setPiMutation(true);
        const session = String(fullSource.sessionId);
        const activity = deleting
          ? {
              session,
              state: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
            }
          : undefined;
        setCleanupActivity(activity);
        try {
          const revision = deleting ? await storage.piCleanupRevision(session) : undefined;
          await sync.stop();
          if (deleting) {
            const deadline = Date.now() + 500;
            while (sessionRequests.has(session) && Date.now() < deadline)
              await new Promise((resolve) => setTimeout(resolve, 10));
            if (sessionRequests.has(session)) {
              json(res, 409, {
                error: 'Session requests are still arriving or pending; data retained',
                retry: true,
              });
              return true;
            }
          }
          if (isShuttingDown()) {
            json(res, 503, { error: 'Context Loom is stopping', retry: true });
            return true;
          }
          const discovery = deleting
            ? await sync
                .verifyMissingSource({
                  root: String(fullSource.root),
                  identity: String(fullSource.identity),
                  sessionId: session,
                })
                .catch(() => undefined)
            : undefined;
          if (!deleting) {
            await sync.scan();
            const state = await storage.getPiSyncState();
            if (state?.phase !== 'idle' || Number(state.failed) !== 0) {
              json(res, 409, { error: 'Sync incomplete or source conflict; operation refused' });
              return true;
            }
          }
          const current = await storage.listPiSources();
          const matching = current.filter(
            (item) => item.sessionId === fullSource.sessionId && item.status !== 'cleaned',
          );
          if (
            matching.length !== 1 ||
            matching[0]?.id !== fullSource.id ||
            matching[0]?.identity !== fullSource.identity
          ) {
            json(res, 409, {
              error: 'Source changed or session IDs conflict; operation refused',
              ...(deleting ? { retry: true } : {}),
            });
            return true;
          }
          if (deleting) {
            if (!discovery || !activity || revision === undefined) {
              json(res, 409, {
                error: 'Source absence or root identity cannot be verified; data retained',
                retry: true,
              });
              return true;
            }
            if (Atomics.load(activity.state, 0) !== 0 || sessionRequests.has(session)) {
              json(res, 409, {
                error: 'Session requests arrived or are still pending; data retained',
                retry: true,
              });
              return true;
            }
            let cleaned = false;
            try {
              cleaned = await storage.cleanupMissingPiSource(
                id,
                String(fullSource.identity),
                Number(fullSource.activeGeneration),
                {
                  ...discovery,
                  sourcePath: String(fullSource.path),
                  revision,
                  activity: activity.state,
                },
              );
            } catch {
              // In-progress records or changed ownership must keep all data.
            }
            if (!cleaned) {
              json(res, 409, {
                error: 'Source, root identity, or pending writes prevent cleanup; data retained',
                retry: true,
              });
              return true;
            }
            json(res, 200, { ok: true });
          } else if (parts[1] === 'hide') {
            await storage.hidePiSession(String(fullSource.sessionId));
            const baselineEstablished = await sync.establishHideBaseline(id);
            json(res, 200, { ok: true, baselineEstablished });
          } else {
            await storage.restorePiSession(String(fullSource.sessionId));
            json(res, 200, { ok: true });
          }
        } finally {
          setCleanupActivity(undefined);
          setPiMutation(false);
          if (isSyncStarted()) sync.start(!deleting);
        }
        return true;
      }
    }

    return false;
  };

  return {
    handle,
    readCurrentRequest,
    hasLivePiClient: (sessionId: string) => piCurrent.hasLiveClient(sessionId),
  };
}
