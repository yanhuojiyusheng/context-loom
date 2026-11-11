import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const KEY = /^[a-f0-9]{16}$/;
// 原始请求只用于对照，不需要长期保留；留下最近的若干个，磁盘占用有上限。
const KEEP = 200;
const PRUNE_EVERY = 20;
const QUEUED = 8;
// 原始请求只对紧接着的那次转发有意义：留太久只会被后面的请求错认。
const CLAIM_TTL_MS = 2 * 60_000;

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
    const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
    const last = [...messages].reverse().find((message) => asObject(message)?.role === 'user');
    const tail = asObject(last) ? textOf(asObject(last)?.content).trim() : '';
    return { model: parsed?.model, tail: tail || null };
  } catch {
    return { model: undefined, tail: null };
  }
}

/**
 * pi 在 `before_provider_request` 里送来的原始请求体。
 *
 * bili（ACP）在 pi 进程内拦截 fetch 后重建请求，代理只能收到改写后的 body；这份原始
 * 请求由扩展先一步送到这里，用来对照「pi 原本要发什么」和「实际转发了什么」。
 * 请求体按内容哈希去重，只在本机保存，不含解码后的密钥。
 */
export class PiPayloadStore {
  private readonly dir: string;
  private readonly pending = new Map<string, Queued[]>();
  private writes = 0;

  constructor(dir: string) {
    this.dir = dir;
  }

  /** 保存一份原始请求体，返回内容哈希；同一会话里按到达顺序排队等待代理记录认领。 */
  async put(sessionId: string, body: string): Promise<string> {
    const key = createHash('sha256')
      .update(sessionId)
      .update('\n')
      .update(body)
      .digest('hex')
      .slice(0, 16);
    await mkdir(this.dir, { recursive: true });
    // 同一 key 的内容完全相同，重复覆盖只付出一次写的代价。
    await writeFile(join(this.dir, `${key}.json`), body);
    const queued = (this.pending.get(sessionId) ?? []).filter((item) => item.key !== key);
    queued.push({ key, at: Date.now(), ...describe(body) });
    // 只留最近的几个：请求失败或没走到代理时，旧条目不该无限堆积。
    this.pending.set(sessionId, queued.slice(-QUEUED));
    this.writes += 1;
    if (this.writes % PRUNE_EVERY === 0) void this.prune().catch(() => {});
    return key;
  }

  /**
   * 按模型和用户消息筛选未过期的捕获，优先认领最新匹配项。内容校验只是启发式，
   * 相同内容的多次请求仍无法仅靠这些字段确定对应关系。
   */
  take(sessionId: string, payload: unknown, now = Date.now()): string | undefined {
    const queued = this.pending.get(sessionId);
    if (!queued) return undefined;
    const received = asObject(payload);
    const model = received?.model;
    const users = Array.isArray(received?.messages) ? userTexts(received.messages) : null;
    const live = queued.filter((item) => now - item.at <= CLAIM_TTL_MS);
    // 新一次捕获可能在旧请求未到达代理后入队；优先认领最新匹配项，避免旧条目错位。
    const match = live.findLast(
      (item) =>
        (item.model === undefined || model === undefined || item.model === model) &&
        (item.tail === null || users === null || users.has(item.tail)),
    );
    const remaining = match ? live.slice(live.indexOf(match) + 1) : [];
    if (remaining.length) this.pending.set(sessionId, remaining);
    else this.pending.delete(sessionId);
    return match?.key;
  }

  async read(key: string): Promise<string | undefined> {
    if (!KEY.test(key)) return undefined;
    try {
      return await readFile(join(this.dir, `${key}.json`), 'utf8');
    } catch {
      return undefined;
    }
  }

  private async prune(): Promise<void> {
    let names: string[];
    try {
      names = (await readdir(this.dir)).filter((name) => name.endsWith('.json'));
    } catch {
      return;
    }
    if (names.length <= KEEP) return;
    const stamped = await Promise.all(
      names.map(async (name) => {
        try {
          return { name, at: (await stat(join(this.dir, name))).mtimeMs };
        } catch {
          return undefined;
        }
      }),
    );
    const ordered = stamped
      .filter((item): item is { name: string; at: number } => item !== undefined)
      .sort((a, b) => b.at - a.at);
    for (const item of ordered.slice(KEEP))
      await unlink(join(this.dir, item.name)).catch(() => {});
  }
}
