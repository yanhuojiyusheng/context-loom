import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { AsyncStorage } from './async-storage.ts';
import { piHistoryTools, piSystemContent, projectPiBranch } from './pi-history.ts';
import { PiSync } from './pi-sync.ts';
import { decodeResponse, object } from './protocol.ts';
import { projectRoot } from './service.ts';
import { inferPiUserTokenDeltas, inferUserTokenDelta } from './token-delta.ts';
import { backendOf, requestTokens } from './tokens.ts';
import { WriteQueue, type WriteQueueOptions } from './write-queue.ts';

const LIMIT = 32 * 1024 * 1024;
const ID = /^[a-f0-9-]{36}$/;
const hopHeaders = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];
function headersWithoutHop(headers: IncomingHttpHeaders) {
  const copy = { ...headers };
  for (const name of [
    ...hopHeaders,
    ...(headers.connection ?? '').split(',').map((name) => name.trim().toLowerCase()),
  ])
    delete copy[name];
  return copy;
}
// pi 的会话标题规则是「重命名后的名字，否则首条用户消息」，这里照同一规则取值。
function headerText(value: string | string[] | undefined): string | null {
  const text = Array.isArray(value) ? value[0] : value;
  if (!text) return null;
  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    // 不是百分号编码时按原样使用，保留对旧记录的兼容。
  }
  const cleaned = decoded.replace(/[\r\n\t]+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 200) : null;
}
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (!part || typeof part !== 'object') return '';
      const { type, text } = part as { type?: unknown; text?: unknown };
      return type === 'text' && typeof text === 'string' ? text : '';
    })
    .join(' ');
}

// 历史没有请求体可读，但投影消息的形状与请求一致：用同一个分词器估算，
// 网页就能像请求视图一样给每个子块标 token 数和占比。
function piHistoryTokens(messages: unknown[]) {
  let backend: string | null = null;
  const prepared = messages.map((message) => {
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
  return requestTokens({ messages: prepared, tools: piHistoryTools(messages) }, backend);
}
export function firstUserText(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const { role, content } = message as { role?: unknown; content?: unknown };
    if (role !== 'user') continue;
    const raw = messageText(content).replace(/\s+/g, ' ').trim();
    if (!raw) continue;
    // 上游/中间代理有时把纯标记塞在正文前面（例如 bili 代理的 <acp …>m00001</acp>），
    // 标题只保留人看得懂的部分；只有剥掉后为空才退回原文。
    const stripped = raw.replace(/^(?:<[^<>]{1,120}>[^<>]*<\/[^<>]{1,120}>\s*)+/u, '').trim();
    const text = stripped || raw;
    return text.length > 120 ? `${text.slice(0, 120)}…` : text;
  }
  return null;
}
function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(value));
}
export function createLoomServer({
  dataDir,
  storage = new AsyncStorage(join(dataDir, 'loom.sqlite')),
  writeWaitMs = 1000,
  queueOptions,
  piRoots,
}: {
  dataDir: string;
  storage?: AsyncStorage;
  writeWaitMs?: number;
  queueOptions?: WriteQueueOptions;
  piRoots?: string[];
}) {
  const agentDir = process.env.PI_CODING_AGENT_DIR
    ? resolve(process.env.PI_CODING_AGENT_DIR.replace(/^~(?=$|[\\/])/, homedir()))
    : join(homedir(), '.pi', 'agent');
  const roots = piRoots ?? [
    join(agentDir, 'sessions'),
    ...(process.env.LOOM_PI_SESSION_DIRS ?? '')
      .split(delimiter)
      .filter(Boolean)
      .map((root) => resolve(root.replace(/^~(?=$|[\\/])/, homedir()))),
  ];
  const sync = new PiSync(storage, { roots });
  let piMutation = false;
  let syncStarted = false;
  const blockedSessions = new Set<string>();
  const sessionRequests = new Map<string, number>();
  const warnings: string[] = [];
  const warn = (message: string) => {
    warnings.push(`${new Date().toISOString()} ${message}`);
    if (warnings.length > 20) warnings.shift();
    console.error(`[loom] ${message}`);
  };
  const active = new Set<string>();
  let storageError: string | null = null;
  let missing = 0;
  const queue = new WriteQueue(storage, queueOptions);
  const failed = (id: string, error: unknown) => {
    missing++;
    storageError = String(error);
    warn(`记录失败：${id}；模型通信继续，磁盘历史可能缺失。`);
  };
  const displayState = (id: string, state: string, error: string | null) =>
    state === 'in_progress' && !active.has(id)
      ? { state: 'interrupted', error: '响应记录尚未写入或已缺失' }
      : { state, error };
  const load = async (id: string) => {
    const row = await storage.get(id);
    if (!row) return undefined;
    return {
      id: row.id,
      sessionId: row.sessionId,
      branchId: row.branchId,
      createdAt: row.createdAt,
      ...row.summary,
      request: row.request,
      forwardedRequest: row.forwardedRequest,
      ...displayState(row.id, row.status, row.error),
      response: row.response ?? { raw: '', ...decodeResponse('', true) },
    };
  };
  const server = createServer(async (req, res) => {
    let releaseRequest = () => {};
    let responseOwnsRequest = false;
    try {
      const host = req.headers.host ?? '';
      if (
        !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) ||
        (req.headers.origin && req.headers.origin !== `http://${host}`)
      ) {
        json(res, 403, { error: 'Only same-origin localhost access is allowed' });
        return;
      }
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      const assets: Record<string, [string, string]> = {
        '/': ['index.html', 'text/html; charset=utf-8'],
        '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
        '/style.css': ['style.css', 'text/css; charset=utf-8'],
      };
      const asset = assets[path];
      if (req.method === 'GET' && asset) {
        const body = await readFile(
          join(projectRoot, path === '/app.js' ? 'dist/web/app.js' : `web/${asset[0]}`),
        );
        res.writeHead(200, {
          'content-type': asset[1],
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy':
            "default-src 'self'; img-src 'self' data: http: https:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
        });
        res.end(body);
        return;
      }
      if (req.method === 'GET' && path === '/api/status') {
        json(res, 200, {
          service: 'context-loom',
          protocolVersion: 1,
          capabilities: ['pi-session-sync-v1'],
          pid: process.pid,
          dataDir: resolve(dataDir),
          warnings,
          storage: {
            pending: queue?.pending.items ?? 0,
            pendingBytes: queue?.pending.bytes ?? 0,
            error: storageError,
            missing,
          },
        });
        return;
      }
      if (path === '/api/pi/sync') {
        if (req.method === 'GET') {
          json(
            res,
            200,
            (await storage.getPiSyncState()) ?? {
              phase: 'idle',
              completed: 0,
              failed: 0,
              error: null,
            },
          );
          return;
        }
        if (req.method === 'POST') {
          let body = '';
          for await (const chunk of req) {
            body += chunk.toString();
            if (body.length > 4096) {
              json(res, 413, { error: 'Request too large' });
              return;
            }
          }
          let mode: unknown;
          try {
            mode = JSON.parse(body).mode;
          } catch {
            json(res, 400, { error: 'Invalid sync mode' });
            return;
          }
          if (mode !== 'all' && mode !== 'failed') {
            json(res, 400, { error: 'Invalid sync mode' });
            return;
          }
          if (piMutation) {
            json(res, 409, { error: 'Session operation in progress' });
            return;
          }
          void sync.scan(mode).catch(() => warn('pi 同步失败。'));
          json(res, 202, { accepted: true });
          return;
        }
      }
      if (path === '/api/pi/sessions' && req.method === 'GET') {
        const sources = (await storage.listPiSources()).filter(
          (source) => source.status !== 'cleaned',
        );
        const hidden = await storage.listHiddenPiSessions();
        json(
          res,
          200,
          sources.map((source) => ({
            ...source,
            hidden:
              sources.filter((other) => other.sessionId === source.sessionId).length === 1 &&
              hidden.some((item) => item.sessionId === source.sessionId),
            hiddenBaselineEstablished: hidden.some(
              (item) => item.sessionId === source.sessionId && item.baselineOffset !== null,
            ),
            conflict: sources.filter((other) => other.sessionId === source.sessionId).length > 1,
          })),
        );
        return;
      }
      if (path.startsWith('/api/pi/sessions/')) {
        const parts = path.slice('/api/pi/sessions/'.length).split('/');
        let id: string;
        try {
          id = decodeURIComponent(parts[0] ?? '');
          if (!id || id.includes('/') || id.includes('\\')) throw new Error();
        } catch {
          json(res, 400, { error: 'Invalid source ID' });
          return;
        }
        const sources = await storage.listPiSources();
        const source = sources.find((item) => item.id === id);
        if (!source || source.status === 'cleaned') {
          json(res, 404, { error: 'Source not found' });
          return;
        }
        if (req.method === 'GET' && parts.length === 1) {
          const rows = await storage.listPiEntries(id);
          const header = (await storage.listPiGenerations(id)).find((item) => item.active)
            ?.checkpoint?.header;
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
          const leaf = new URL(req.url ?? '/', 'http://localhost').searchParams.get('leaf');
          if (leaf !== null && !entries.some((entry) => entry.id === leaf)) {
            json(res, 404, { error: 'Branch not found' });
            return;
          }
          const parents = new Set(entries.map((entry) => entry.parentId));
          const leaves = entries.filter((entry) => !parents.has(entry.id)).map((entry) => entry.id);
          const projection = projectPiBranch(entries, leaf ?? undefined);
          json(res, 200, {
            source,
            leaves,
            projection,
            tools: piHistoryTools(projection.messages),
            inferredUserTokens: inferPiUserTokenDeltas(projection.projectedEntries),
            tokens: piHistoryTokens(projection.messages),
          });
          return;
        }
        if (
          req.method === 'POST' &&
          parts.length === 2 &&
          ['hide', 'restore', 'delete-missing'].includes(parts[1] ?? '')
        ) {
          const deleting = parts[1] === 'delete-missing';
          if (deleting) {
            let body = '';
            for await (const chunk of req) {
              body += chunk.toString();
              if (body.length > 4096) {
                json(res, 413, { error: 'Request too large' });
                return;
              }
            }
            let confirmed = false;
            try {
              confirmed = JSON.parse(body).confirm === true;
            } catch {}
            if (!confirmed) {
              json(res, 409, { error: 'Explicit cleanup confirmation is required' });
              return;
            }
          }
          if (piMutation) {
            json(res, 409, { error: 'Session operation in progress' });
            return;
          }
          piMutation = true;
          const session = String(source.sessionId);
          if (deleting) blockedSessions.add(session);
          try {
            await sync.stop();
            if (deleting) {
              const deadline = Date.now() + 500;
              while (sessionRequests.has(session) && Date.now() < deadline)
                await new Promise((resolve) => setTimeout(resolve, 10));
              if (sessionRequests.has(session)) {
                json(res, 409, {
                  error: 'Session requests are still arriving or pending; data retained',
                });
                return;
              }
            }
            await sync.scan();
            const state = await storage.getPiSyncState();
            if (!state || state.phase !== 'idle' || Number(state.failed) !== 0) {
              json(res, 409, { error: 'Sync incomplete or source conflict; operation refused' });
              return;
            }
            const current = await storage.listPiSources();
            const matching = current.filter((item) => item.sessionId === source.sessionId);
            if (
              matching.length !== 1 ||
              matching[0]?.id !== source.id ||
              matching[0]?.identity !== source.identity
            ) {
              json(res, 409, {
                error: 'Source changed or session IDs conflict; operation refused',
              });
              return;
            }
            if (deleting) {
              const currentSource = matching[0]!;
              let absent = false;
              try {
                await lstat(String(source.path));
              } catch (error) {
                absent = (error as NodeJS.ErrnoException).code === 'ENOENT';
              }
              const root = String(source.root);
              const rootStat = await stat(root);
              if (
                !absent ||
                currentSource.status !== 'missing' ||
                !rootStat.isDirectory() ||
                (await realpath(root)) !== root ||
                !(await storage.bindPiRoot(root, `${rootStat.dev}:${rootStat.ino}`))
              ) {
                json(res, 409, {
                  error: 'Source absence or root identity cannot be verified; data retained',
                });
                return;
              }
              let cleaned = false;
              try {
                cleaned = await storage.cleanupMissingPiSource(
                  id,
                  String(source.identity),
                  Number(currentSource.activeGeneration),
                );
              } catch {
                // In-progress records or changed ownership must keep all data.
              }
              if (!cleaned) {
                json(res, 409, {
                  error: 'Session ownership or pending writes prevent cleanup; data retained',
                });
                return;
              }
              json(res, 200, { ok: true });
            } else if (parts[1] === 'hide') {
              await storage.hidePiSession(String(source.sessionId));
              const baselineEstablished = await sync.establishHideBaseline(id);
              json(res, 200, { ok: true, baselineEstablished });
            } else {
              await storage.restorePiSession(String(source.sessionId));
              json(res, 200, { ok: true });
            }
          } finally {
            if (deleting) blockedSessions.delete(session);
            piMutation = false;
            if (syncStarted) sync.start();
          }
          return;
        }
      }
      if (req.method === 'GET' && path === '/api/cost-totals') {
        json(res, 200, await storage.listSessionCostTotals());
        return;
      }
      if (req.method === 'GET' && path === '/api/requests') {
        const records = (await storage.list()).map((row) => ({
          id: row.id,
          sessionId: row.sessionId,
          branchId: row.branchId,
          createdAt: row.createdAt,
          ...row.summary,
          ...displayState(row.id, row.status, row.error),
        }));
        json(res, 200, records);
        return;
      }
      if (path.startsWith('/api/requests/')) {
        const id = path.slice('/api/requests/'.length);
        if (!ID.test(id)) {
          json(res, 400, { error: 'Invalid record ID' });
          return;
        }
        if (req.method === 'GET') {
          const record = await load(id);
          if (!record) {
            json(res, 404, { error: 'Record not found' });
            return;
          }
          const sameSession = (await storage.list()).filter(
            (row) => row.sessionId === record.sessionId,
          );
          const position = sameSession.findIndex((row) => row.id === id);
          const previousId = position >= 0 ? sameSession[position + 1]?.id : undefined;
          const previous = previousId ? await load(previousId) : undefined;
          const inferredUserTokens = previous ? inferUserTokenDelta(previous, record) : undefined;
          json(res, 200, {
            ...record,
            tokens: requestTokens(record.forwardedRequest ?? record.request, backendOf(record)),
            inferredUserTokens,
          });
          return;
        }
        if (req.method === 'DELETE') {
          if (!(await storage.delete(id))) {
            json(res, 404, { error: 'Record not found' });
            return;
          }
          res.writeHead(204);
          res.end();
          return;
        }
      }
      if (
        req.method !== 'POST' ||
        !path.startsWith('/proxy/') ||
        !path.endsWith('/chat/completions')
      ) {
        json(res, 404, { error: 'Not found' });
        return;
      }
      let upstream: URL;
      try {
        const base = decodeURIComponent(path.slice('/proxy/'.length, -'/chat/completions'.length));
        upstream = new URL(`${base.replace(/\/$/, '')}/chat/completions`);
        if (
          !['http:', 'https:'].includes(upstream.protocol) ||
          upstream.username ||
          upstream.password ||
          upstream.search ||
          upstream.hash
        )
          throw new Error('Invalid URL');
      } catch {
        json(res, 400, { error: 'Invalid upstream base URL' });
        return;
      }
      const sessionHeader = req.headers['x-loom-session'];
      if (typeof sessionHeader === 'string') {
        if (blockedSessions.has(sessionHeader)) {
          json(res, 409, { error: 'Session cleanup in progress; retry the request' });
          return;
        }
        sessionRequests.set(sessionHeader, (sessionRequests.get(sessionHeader) ?? 0) + 1);
        let released = false;
        releaseRequest = () => {
          if (released) return;
          released = true;
          const count = (sessionRequests.get(sessionHeader) ?? 1) - 1;
          if (count === 0) sessionRequests.delete(sessionHeader);
          else sessionRequests.set(sessionHeader, count);
        };
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > LIMIT) {
          json(res, 413, { error: 'Request exceeds 32 MiB' });
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks);
      let payload: Record<string, unknown>;
      try {
        payload = object(JSON.parse(body.toString('utf8')));
        if (!Array.isArray(payload.messages)) throw new Error('Missing messages');
      } catch {
        json(res, 400, { error: 'Expected a Chat Completions JSON request with messages' });
        return;
      }
      const id = randomUUID();
      const branchHeader = req.headers['x-loom-branch'];
      const record = {
        id,
        createdAt: new Date().toISOString(),
        sessionId: typeof sessionHeader === 'string' ? sessionHeader : `unassigned-${id}`,
        sessionName: headerText(req.headers['x-loom-session-name']),
        branchId: typeof branchHeader === 'string' ? branchHeader : null,
        upstream: `${upstream.origin}${upstream.pathname}`,
        request: payload,
        forwardedRequest: payload,
        status: 0,
        response: { raw: '', ...decodeResponse('', true) },
        error: null as string | null,
      };
      const summary = {
        upstream: record.upstream,
        sessionName: record.sessionName,
        model: payload.model,
        firstUser: firstUserText(payload.messages),
        status: 0,
        complete: false,
        usage: null,
      };
      const requestTicket = queue.create({
        id,
        sessionId: record.sessionId,
        branchId: record.branchId,
        createdAt: record.createdAt,
        request: payload,
        forwardedRequest: payload,
        summary,
      });
      active.add(id);
      let reported = false;
      const reportFailure = (error: unknown) => {
        if (!reported) {
          reported = true;
          failed(id, error);
        }
      };
      void requestTicket.done.then((result) => {
        if (!result.ok) reportFailure(result.error ?? result.reason);
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiting = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          reportFailure('存储写入等待超时');
          resolve();
        }, writeWaitMs);
      });
      await Promise.race([requestTicket.done, waiting]);
      if (timer) clearTimeout(timer);
      const headers = headersWithoutHop(req.headers);
      for (const key of Object.keys(headers)) if (key.startsWith('x-loom-')) delete headers[key];
      headers.host = upstream.host;
      headers['content-length'] = String(body.length);
      headers['accept-encoding'] = 'identity';
      let finished = false;
      let incoming: import('node:http').IncomingMessage | undefined;
      const captured: Buffer[] = [];
      let capturedBytes = 0;
      let truncated = false;
      const capturedText = () => Buffer.concat(captured).toString('utf8');
      const finish = (error: string | null) => {
        if (finished) return;
        finished = true;
        active.delete(id);
        const raw = capturedText();
        record.response = {
          raw,
          ...decodeResponse(raw, payload.stream === true),
        };
        record.error =
          error ??
          (truncated ? 'Response exceeds 32 MiB capture limit' : record.response.upstreamError);
        if (record.error || record.status >= 400) record.response.complete = false;
        if (requestTicket.accepted) {
          const completion = {
            status: (record.error || record.status >= 400
              ? 'error'
              : record.response.complete
                ? 'complete'
                : 'interrupted') as 'error' | 'complete' | 'interrupted',
            response: record.response,
            rawResponse: raw,
            error: record.error,
            summary: {
              status: record.status,
              complete: record.response.complete,
              usage: record.response.usage,
              responseModel: record.response.model,
              responseId: record.response.responseId,
            },
          };
          const ticket = requestTicket.complete(completion);
          void Promise.all([requestTicket.done, ticket.done]).then(([, result]) => {
            if (!result.ok && result.reason !== 'dependency')
              reportFailure(result.error ?? result.reason);
            releaseRequest();
          });
        } else {
          void requestTicket.done.then(releaseRequest);
        }
      };
      const outgoing = (upstream.protocol === 'https:' ? httpsRequest : httpRequest)(
        upstream,
        { method: 'POST', headers },
        (upstreamRes) => {
          incoming = upstreamRes;
          record.status = upstreamRes.statusCode ?? 502;
          res.writeHead(record.status, headersWithoutHop(upstreamRes.headers));
          upstreamRes.on('data', (chunk: Buffer) => {
            const remaining = LIMIT - capturedBytes;
            if (remaining > 0) {
              captured.push(chunk.subarray(0, remaining));
              capturedBytes += Math.min(remaining, chunk.length);
            }
            if (chunk.length > remaining) truncated = true;
          });
          upstreamRes.on('end', () => finish(null));
          upstreamRes.on('error', () => {
            finish('Upstream response interrupted');
            res.destroy();
          });
          upstreamRes.pipe(res);
        },
      );
      outgoing.setTimeout(300_000, () => outgoing.destroy(new Error('Upstream idle timeout')));
      outgoing.on('error', () => {
        finish('Upstream connection failed or timed out');
        if (!res.headersSent) json(res, 502, { error: record.error });
        else res.destroy();
      });
      res.on('close', () => {
        if (!res.writableFinished) {
          // pi 收到 [DONE] 后会立刻挂断，而上游可能还开着连接：流已经完整结束就不算中断，
          // 否则每次正常回答都会被记成「客户端断开」。
          finish(
            decodeResponse(capturedText(), payload.stream === true).complete
              ? null
              : 'Client disconnected',
          );
          incoming?.destroy();
          outgoing.destroy();
        }
      });
      responseOwnsRequest = true;
      outgoing.end(body);
    } catch {
      warn('请求处理或存储读取失败，请检查本地数据目录。');
      if (!res.headersSent) json(res, 500, { error: 'Local request or storage failure' });
      else res.destroy();
    } finally {
      if (!responseOwnsRequest) releaseRequest();
    }
  });
  return Object.assign(server, {
    ready: () => storage.waitUntilReady(),
    startSync: () => {
      syncStarted = true;
      sync.start();
    },
    async shutdown(): Promise<void> {
      syncStarted = false;
      await sync.stop();
      const drained = await queue?.close();
      if (drained === false) {
        warn('存储队列排空超时，记录可能缺失。');
        throw new Error('Storage queue drain timed out');
      }
      await storage.close();
    },
  });
}
