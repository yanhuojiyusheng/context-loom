import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { requestContext } from './protocol.ts';

const KEY = /^[a-f0-9]{16}$/;
// 原始请求只用于对照，不需要长期保留；只限制近期份数，不是固定字节上限。
const KEEP = 200;
const PRUNE_EVERY = 20;
const QUEUED = 8;
const MAX_PENDING_SESSIONS = 256;
// 原始请求只对紧接着的那次转发有意义：留太久只会被后面的请求错认。
const CLAIM_TTL_MS = 2 * 60_000;
const SAFE_OPEN_FLAGS = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

type Queued = {
  key: string;
  at: number;
  /** 挂起时记下的模型名，用来确认「这份请求就是这次转发的」（bili 不改模型）。 */
  model: unknown;
  /** 最后一条用户消息的文本：换了用户输入的请求认不上，避免错配到上一轮。 */
  tail: string | null;
};

const asObject = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      const item = asObject(part);
      return typeof item?.text === 'string' ? item.text : '';
    })
    .join('');
}

function userTexts(messages: readonly unknown[]): Set<string> | null {
  const texts = new Set<string>();
  for (const message of messages) {
    const item = asObject(message);
    if (item?.role !== 'user') continue;
    const text = textOf(item.content).trim();
    if (text) texts.add(text);
  }
  return texts.size ? texts : null;
}

function describe(body: string): Pick<Queued, 'model' | 'tail'> {
  try {
    const parsed = asObject(JSON.parse(body));
    const envelope = asObject(parsed?.payload) ?? parsed;
    const context = requestContext(envelope ?? {});
    const messages = Array.isArray(context.messages) ? context.messages : [];
    const last = [...messages].reverse().find((message) => asObject(message)?.role === 'user');
    const tail = asObject(last) ? textOf(asObject(last)?.content).trim() : '';
    return { model: envelope?.model, tail: tail || null };
  } catch {
    return { model: undefined, tail: null };
  }
}

/**
 * pi 在 provider 调用进入 fetch 前送来的原始请求体。
 *
 * bili（ACP）在 pi 进程内拦截 fetch 后重建请求，代理只能收到改写后的 body；这份原始
 * 请求由扩展先一步送到这里，用来对照「pi 原本要发什么」和「实际转发了什么」。
 * 请求体按内容哈希去重，只在本机保存，不含解码后的密钥。
 */
type PayloadBackend = {
  putPiPayload(key: string, body: string, at: number): Promise<void>;
  readPiPayload(key: string): Promise<string | undefined>;
  listPiPayloads(): Promise<{ key: string; at: number }[]>;
  deletePiPayloads(entries: readonly { key: string; at: number }[]): Promise<void>;
};

export class PiPayloadStore {
  private readonly dir: string;
  private readonly pending = new Map<string, Queued[]>();
  private readonly exact = new Map<string, Pick<Queued, 'key' | 'at'>>();
  private writes = 0;
  private pendingBytes = 0;
  private pruning: Promise<void> | undefined;
  private pruneRequested = false;
  private readonly backend: PayloadBackend | undefined;

  constructor(dir: string, backend?: PayloadBackend) {
    this.dir = dir;
    this.backend = backend;
  }

  /** 新客户端按调用 ID 关联。旧客户端仍按会话维护待认领队列。 */
  async put(sessionId: string, body: string, requestId?: string): Promise<string> {
    const key = createHash('sha256')
      .update(sessionId)
      .update('\n')
      .update(body)
      .digest('hex')
      .slice(0, 16);
    if (this.backend) {
      const bytes = Buffer.byteLength(body);
      if (this.pendingBytes + bytes > 128 * 1024 * 1024)
        throw new Error('Raw payload queue is full');
      this.pendingBytes += bytes;
      try {
        await this.backend.putPiPayload(key, body, Date.now());
      } finally {
        this.pendingBytes -= bytes;
      }
    } else {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const target = join(this.dir, `${key}.json`);
      const temp = join(this.dir, `.${key}.${process.pid}.${randomUUID()}.tmp`);
      try {
        await writeFile(temp, body, { mode: 0o600, flag: 'wx' });
        await rename(temp, target);
      } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
      }
    }
    if (requestId !== undefined) {
      const now = Date.now();
      const identity = JSON.stringify([sessionId, requestId]);
      this.exact.delete(identity);
      this.exact.set(identity, { key, at: now });
      if (this.exact.size > KEEP) {
        for (const [id, entry] of this.exact) {
          if (now - entry.at > CLAIM_TTL_MS) this.exact.delete(id);
        }
        while (this.exact.size > KEEP) {
          const oldest = this.exact.keys().next().value;
          if (oldest === undefined) break;
          this.exact.delete(oldest);
        }
      }
    } else {
      const now = Date.now();
      const queued = (this.pending.get(sessionId) ?? []).filter(
        (item) => item.key !== key && now - item.at <= CLAIM_TTL_MS,
      );
      queued.push({ key, at: now, ...describe(body) });
      this.pending.delete(sessionId);
      this.pending.set(sessionId, queued.slice(-QUEUED));
      while (this.pending.size > MAX_PENDING_SESSIONS) {
        const oldest = this.pending.keys().next().value;
        if (oldest === undefined) break;
        this.pending.delete(oldest);
      }
    }
    this.writes += 1;
    if (this.writes % PRUNE_EVERY === 0) this.requestPrune();
    return key;
  }

  /**
   * 新协议只按会话和调用 ID 查找。旧协议仍按模型和用户消息筛选未过期的捕获。
   */
  take(
    sessionId: string,
    payload: unknown,
    now = Date.now(),
    requestId?: string,
  ): string | undefined {
    if (requestId !== undefined) {
      const identity = JSON.stringify([sessionId, requestId]);
      const exact = this.exact.get(identity);
      if (!exact) return undefined;
      if (now - exact.at <= CLAIM_TTL_MS) return exact.key;
      this.exact.delete(identity);
      return undefined;
    }
    const queued = this.pending.get(sessionId);
    if (!queued) return undefined;
    const received = requestContext(asObject(payload) ?? {});
    const model = received?.model;
    const users = Array.isArray(received?.messages) ? userTexts(received.messages) : null;
    const live = queued.filter((item) => now - item.at <= CLAIM_TTL_MS);
    if (!live.length) {
      this.pending.delete(sessionId);
      return undefined;
    }
    // 新一次捕获可能在旧请求未到达代理后入队；优先认领最新匹配项，避免旧条目错位。
    const match = live.findLast(
      (item) =>
        (item.model === undefined || model === undefined || item.model === model) &&
        (item.tail === null || users === null || users.has(item.tail)),
    );
    // 不匹配的请求不会消耗待认领捕获，保留队列等真正对应的请求来认领。
    if (!match) {
      this.pending.set(sessionId, live);
      return undefined;
    }
    const remaining = live.slice(live.indexOf(match) + 1);
    if (remaining.length) this.pending.set(sessionId, remaining);
    else this.pending.delete(sessionId);
    return match.key;
  }

  async read(key: string, signal?: AbortSignal): Promise<string | undefined> {
    if (!KEY.test(key)) return undefined;
    signal?.throwIfAborted();
    const stored = await this.backend?.readPiPayload(key);
    signal?.throwIfAborted();
    if (stored !== undefined) return stored;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const filePath = join(this.dir, `${key}.json`);
      const before = await lstat(filePath);
      if (!before.isFile()) return undefined;
      handle = await open(filePath, constants.O_RDONLY | SAFE_OPEN_FLAGS);
      const info = await handle.stat();
      if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino) return undefined;
      const text = await handle.readFile({ encoding: 'utf8', signal });
      signal?.throwIfAborted();
      return text;
    } catch {
      signal?.throwIfAborted();
      return undefined;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  private requestPrune(): void {
    this.pruneRequested = true;
    if (this.pruning) return;
    this.pruning = (async () => {
      while (this.pruneRequested) {
        this.pruneRequested = false;
        await this.prune();
      }
    })()
      .catch(() => {})
      .finally(() => {
        this.pruning = undefined;
      });
  }

  private async prune(): Promise<void> {
    let names: string[] = [];
    try {
      names = (await readdir(this.dir)).filter(
        (name) => name.endsWith('.json') && KEY.test(name.slice(0, -5)),
      );
    } catch {
      /* old file cache is optional */
    }
    const saved = (await this.backend?.listPiPayloads()) ?? [];
    if (names.length + saved.length <= KEEP) return;
    const stamped: Array<{ name: string; at: number; ino: number } | undefined> = [];
    for (let index = 0; index < names.length; index += 64) {
      const chunk = names.slice(index, index + 64);
      const results = await Promise.all(
        chunk.map(async (name) => {
          try {
            const info = await stat(join(this.dir, name));
            return { name, at: info.mtimeMs, ino: info.ino };
          } catch {
            return undefined;
          }
        }),
      );
      stamped.push(...results);
    }
    const stampedByKey = new Map<string, { at: number; ino: number }>();
    for (const item of stamped) {
      if (item) stampedByKey.set(item.name.slice(0, -5), { at: item.at, ino: item.ino });
    }
    const ordered = [
      ...stamped
        .filter((item): item is { name: string; at: number; ino: number } => item !== undefined)
        .map((item) => ({ ...item, key: item.name.slice(0, -5), file: true })),
      ...saved.map((item) => ({ ...item, name: `${item.key}.json`, file: false })),
    ].sort((a, b) => b.at - a.at || b.key.localeCompare(a.key));
    const keep = new Set<string>();
    const remove: string[] = [];
    for (const item of ordered) {
      if (keep.has(item.key)) continue;
      if (keep.size < KEEP) {
        keep.add(item.key);
        continue;
      }
      remove.push(item.key);
    }
    const now = Date.now();
    const liveKeys = new Set<string>();
    for (const entry of this.exact.values()) {
      if (now - entry.at <= CLAIM_TTL_MS) liveKeys.add(entry.key);
    }
    for (const queued of this.pending.values()) {
      for (const entry of queued) {
        if (now - entry.at <= CLAIM_TTL_MS) liveKeys.add(entry.key);
      }
    }
    // A duplicate legacy file must not resurrect a key removed from the database, while a
    // concurrent put() that refreshed a file during prune must not have its new file deleted.
    for (const key of remove) {
      if (!this.backend && liveKeys.has(key)) continue;
      const target = join(this.dir, `${key}.json`);
      const original = stampedByKey.get(key);
      if (!this.backend && original) {
        const current = await stat(target).catch(() => undefined);
        if (!current || current.mtimeMs !== original.at || current.ino !== original.ino) continue;
      }
      await unlink(target).catch(() => {});
    }
    const removed = new Set(remove);
    const expired = saved.filter((item) => removed.has(item.key) && !liveKeys.has(item.key));
    if (this.backend && expired.length) await this.backend.deletePiPayloads(expired);
  }
}
