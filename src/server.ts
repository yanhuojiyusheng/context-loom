import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join, resolve } from 'node:path';
import { decodeResponse, object } from './protocol.ts';
import { projectRoot } from './service.ts';
import { backendOf, requestTokens } from './tokens.ts';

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
export function createLoomServer({ dataDir }: { dataDir: string }) {
  const warnings: string[] = [];
  const warn = (message: string) => {
    warnings.push(`${new Date().toISOString()} ${message}`);
    if (warnings.length > 20) warnings.shift();
    console.error(`[loom] ${message}`);
  };
  const load = async (id: string) =>
    JSON.parse(await readFile(join(dataDir, `${id}.json`), 'utf8'));
  const save = async (record: Record<string, unknown>) => {
    const path = join(dataDir, `${record.id}.json`);
    try {
      await mkdir(dataDir, { recursive: true });
      await writeFile(`${path}.tmp`, JSON.stringify(record), { mode: 0o600 });
      await rename(`${path}.tmp`, path);
    } catch {
      warn(`记录失败：${record.id}；模型通信继续，磁盘历史可能缺失。`);
    }
  };
  return createServer(async (req, res) => {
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
            "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
        });
        res.end(body);
        return;
      }
      if (req.method === 'GET' && path === '/api/status') {
        json(res, 200, {
          service: 'context-loom',
          protocolVersion: 1,
          pid: process.pid,
          dataDir: resolve(dataDir),
          warnings,
        });
        return;
      }
      if (req.method === 'GET' && path === '/api/requests') {
        let names: string[];
        try {
          names = await readdir(dataDir);
        } catch (error) {
          if (object(error).code !== 'ENOENT') throw error;
          names = [];
        }
        const records = [];
        for (const name of names.filter(
          (name) => ID.test(name.slice(0, -5)) && name.endsWith('.json'),
        )) {
          try {
            const record = await load(name.slice(0, -5));
            records.push({
              id: record.id,
              sessionId: record.sessionId,
              branchId: record.branchId,
              createdAt: record.createdAt,
              model: record.request?.model,
              status: record.status,
              complete: record.response.complete,
              error: record.error,
              usage: record.response.usage,
              sessionName: record.sessionName ?? null,
              firstUser: firstUserText(record.request?.messages),
            });
          } catch {
            warn(`无法读取记录 ${name}；列表可能不完整。`);
          }
        }
        json(
          res,
          200,
          records.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
        );
        return;
      }
      if (path.startsWith('/api/requests/')) {
        const id = path.slice('/api/requests/'.length);
        if (!ID.test(id)) {
          json(res, 400, { error: 'Invalid record ID' });
          return;
        }
        try {
          if (req.method === 'GET') {
            const record = await load(id);
            // 分块 token 是本地估算：路径与网页上的内容块一一对应，合计与实测差额在页面单列。
            json(res, 200, {
              ...record,
              tokens: requestTokens(record.request, backendOf(record)),
            });
            return;
          }
          if (req.method === 'DELETE') {
            await unlink(join(dataDir, `${id}.json`));
            res.writeHead(204);
            res.end();
            return;
          }
        } catch (error) {
          if (object(error).code !== 'ENOENT') throw error;
          json(res, 404, { error: 'Record not found' });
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
      const sessionHeader = req.headers['x-loom-session'];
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
        const raw = capturedText();
        record.response = {
          raw,
          ...decodeResponse(raw, payload.stream === true),
        };
        record.error =
          error ??
          (truncated ? 'Response exceeds 32 MiB capture limit' : record.response.upstreamError);
        if (record.error || record.status >= 400) record.response.complete = false;
        void save(record);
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
      outgoing.end(body);
    } catch {
      warn('请求处理或存储读取失败，请检查本地数据目录。');
      if (!res.headersSent) json(res, 500, { error: 'Local request or storage failure' });
      else res.destroy();
    }
  });
}
